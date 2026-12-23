const fs = require('fs');
const path = require('path');
const os = require('os');
const dayjs = require('dayjs');
const stateStore = require('./state-store');

// 数据存储路径：统一经 src/paths.js（APICODE_HOME > 兼容旧 ~/.api-usage-tracker > ~/.apicode）
const paths = require('./paths');
function dataFilePath() { return paths.dataPath('records.json'); }

function getStore() {
  try { return stateStore.open(); } catch (e) { return null; }
}

// 确保数据目录存在
function ensureDataDir() {
  paths.ensureDataDir();
}

/** 原子写 records.json（兼容导出快照：外部工具仍可直接读 JSON；并发场景以 SQLite 为准） */
function writeRecordsMirror(records) {
  try {
    ensureDataDir();
    const file = dataFilePath();
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 6);
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2), 'utf-8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) { return false; }
}

/** 从旧 records.json 读取（状态库不可用 / 首次导入） */
function readRecordsFile() {
  const DATA_FILE = dataFilePath();
  if (!fs.existsSync(DATA_FILE)) return [];
  try {
    const data = fs.readFileSync(DATA_FILE, 'utf-8');
    const arr = JSON.parse(data);
    return Array.isArray(arr) ? arr : [];
  } catch (error) {
    console.error('Error reading data file:', error.message);
    return [];
  }
}

// 读取所有记录（优先统一状态库；旧 records.json 首次读取时导入状态库）
function loadRecords() {
  const store = getStore();
  if (store) {
    try {
      const recs = store.allUsage();
      if (recs.length) return recs;
    } catch (e) { /* 回退文件 */ }
    const legacy = readRecordsFile();
    if (legacy.length) {
      try { store.replaceUsage(legacy); } catch (e) { /* ignore */ }
      return legacy;
    }
    return [];
  }
  return readRecordsFile();
}

// 保存记录
function saveRecords(records) {
  ensureDataDir();
  const list = Array.isArray(records) ? records : [];
  const store = getStore();
  if (store) {
    try {
      store.replaceUsage(list);
      writeRecordsMirror(list);
      return;
    } catch (e) { /* 回退文件 */ }
  }
  try {
    fs.writeFileSync(dataFilePath(), JSON.stringify(list, null, 2), 'utf-8');
  } catch (error) {
    throw new Error(`Failed to save records: ${error.message}`);
  }
}

// 添加新记录
function addRecord({ platform, model, inputTokens, outputTokens, cost, note, apiName }) {
  const record = {
    id: Date.now().toString(),
    timestamp: new Date().toISOString(),
    platform: platform.toLowerCase(),
    model: model.toLowerCase(),
    inputTokens: inputTokens || 0,
    outputTokens: outputTokens || 0,
    cost: cost || 0,
    note: note || '',
    apiName: apiName || undefined
  };

  const store = getStore();
  if (store) {
    try {
      // 并发窗口下同一毫秒内可能产生重复 id：加随机后缀避免冲突
      const existing = store.allUsage();
      if (existing.some(r => r && r.id === record.id)) record.id = record.id + '-' + Math.random().toString(36).slice(2, 6);
      store.addUsage(record);
      writeRecordsMirror(store.allUsage());
      return record;
    } catch (e) { /* 回退文件 */ }
  }
  const records = readRecordsFile();
  records.push(record);
  writeRecordsMirror(records);
  return record;
}

// 获取统计数据
function getStats(options = {}) {
  let records = loadRecords();

  // 过滤平台
  if (options.platform) {
    records = records.filter(r => r.platform === options.platform.toLowerCase());
  }

  // 过滤模型
  if (options.model) {
    records = records.filter(r => r.model === options.model.toLowerCase());
  }

  // 过滤日期范围
  if (options.days) {
    const cutoffDate = dayjs().subtract(options.days, 'day');
    records = records.filter(r => dayjs(r.timestamp).isAfter(cutoffDate));
  }

  if (options.from) {
    records = records.filter(r => dayjs(r.timestamp).isAfter(dayjs(options.from)));
  }

  if (options.to) {
    records = records.filter(r => dayjs(r.timestamp).isBefore(dayjs(options.to).add(1, 'day')));
  }

  // 计算统计
  const stats = {
    totalCalls: records.length,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
    byPlatform: {},
    byModel: {},
    records: records
  };

  records.forEach(record => {
    stats.totalInputTokens += record.inputTokens;
    stats.totalOutputTokens += record.outputTokens;
    stats.totalCost += record.cost;

    // 按平台统计
    if (!stats.byPlatform[record.platform]) {
      stats.byPlatform[record.platform] = {
        calls: 0,
        tokens: 0,
        cost: 0
      };
    }
    stats.byPlatform[record.platform].calls++;
    stats.byPlatform[record.platform].tokens += record.inputTokens + record.outputTokens;
    stats.byPlatform[record.platform].cost += record.cost;

    // 按模型统计
    if (!stats.byModel[record.model]) {
      stats.byModel[record.model] = {
        calls: 0,
        tokens: 0,
        cost: 0
      };
    }
    stats.byModel[record.model].calls++;
    stats.byModel[record.model].tokens += record.inputTokens + record.outputTokens;
    stats.byModel[record.model].cost += record.cost;
  });

  return stats;
}

// 列出记录
function listRecords(options = {}) {
  let records = loadRecords();

  // 过滤
  if (options.platform) {
    records = records.filter(r => r.platform === options.platform.toLowerCase());
  }

  if (options.model) {
    records = records.filter(r => r.model === options.model.toLowerCase());
  }

  // 排序（最新的在前）
  records.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  // 限制数量
  if (options.limit) {
    records = records.slice(0, options.limit);
  }

  return records;
}

// 导出数据
function exportData(format = 'json', outputPath) {
  const records = loadRecords();

  if (!outputPath) {
    outputPath = path.join(process.cwd(), `api-usage-export-${Date.now()}.${format}`);
  }

  if (format === 'json') {
    fs.writeFileSync(outputPath, JSON.stringify(records, null, 2), 'utf-8');
  } else if (format === 'csv') {
    // CSV 格式
    const headers = ['ID', 'Timestamp', 'Platform', 'Model', 'Input Tokens', 'Output Tokens', 'Cost', 'Note'];
    const rows = records.map(r => [
      r.id,
      r.timestamp,
      r.platform,
      r.model,
      r.inputTokens,
      r.outputTokens,
      r.cost,
      r.note || ''
    ]);

    const csv = [
      headers.join(','),
      ...rows.map(row => row.map(cell => `"${cell}"`).join(','))
    ].join('\n');

    fs.writeFileSync(outputPath, csv, 'utf-8');
  } else {
    throw new Error(`Unsupported format: ${format}`);
  }

  return outputPath;
}

// 重置所有数据
function resetData() {
  ensureDataDir();
  const store = getStore();
  if (store) { try { store.clearUsage(); } catch (e) { /* ignore */ } }
  const DATA_FILE = dataFilePath();
  if (fs.existsSync(DATA_FILE)) {
    fs.unlinkSync(DATA_FILE);
  }
}

module.exports = {
  dataFilePath,
  addRecord,
  getStats,
  listRecords,
  exportData,
  resetData,
  loadRecords
};
