const fs = require('fs');
const { encryptConfig, decryptConfig } = require('./secrets');
const paths = require('./paths');

// 配置路径统一经 src/paths.js（APICODE_HOME > 兼容旧 ~/.api-usage-tracker > ~/.apicode），
// 每次调用现算，方便测试隔离与 apicode migrate-home 后立即生效。
function configDir() { return paths.dataDir(); }
function configPath() { return paths.configFile(); }

// 确保配置目录存在
function ensureConfigDir() {
  paths.ensureDataDir();
}

// 读取配置
function loadConfig() {
  ensureConfigDir();
  const CONFIG_FILE = configPath();

  if (!fs.existsSync(CONFIG_FILE)) {
    return { apis: [] };
  }

  try {
    const data = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(data);
    // 透明解密 enc:v1: 前缀的 apiKey；明文配置照常读取（向后兼容）
    try { return decryptConfig(parsed); } catch (e) { return parsed; }
  } catch (error) {
    console.error('Error reading config file:', error.message);
    return { apis: [] };
  }
}

function serializeConfig(config) {
  // 已加密的 apiKey 原样保留，避免同步偏好时重新生成密文。
  let out = config;
  if (!config || config.encryptKeys !== false) {
    try { out = encryptConfig(config); } catch { out = config; }
  }
  return JSON.stringify(out, null, 2);
}

// 保存配置
function saveConfig(config) {
  ensureConfigDir();
  const CONFIG_FILE = configPath();

  try {
    fs.writeFileSync(CONFIG_FILE, serializeConfig(config), 'utf-8');
    try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (e) { /* Windows 忽略 */ }
  } catch (error) {
    throw new Error(`Failed to save config: ${error.message}`);
  }
}

// 终端和侧栏可能同时落盘。先独占临时文件，再读取最新配置并原子替换。
function saveChatPreference(key, value) {
  if (!['mode','reasoningEffort','style'].includes(key)) throw Error('无效的对话设置');
  ensureConfigDir();
  const file = configPath();
  const tmp = file + '.chat.tmp';
  let fd;
  for (let i = 0; ; i++) {
    try { fd = fs.openSync(tmp, 'wx', 0o600); break; }
    catch (e) {
      if (e.code !== 'EEXIST' || i >= 20) throw Error('配置文件正忙，请稍后重试');
      // 上次进程异常退出时，回收过期的临时文件。
      try {
        if (Date.now() - fs.statSync(tmp).mtimeMs > 60000) fs.unlinkSync(tmp);
      } catch { /* 另一个进程已提交 */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    let cfg;
    try { cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {apis:[]}; }
    catch { throw Error('无法读取配置，原文件未修改'); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('配置格式错误');
    cfg[key] = value;
    fs.writeFileSync(fd, serializeConfig(cfg), 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// 更新设置只修改对应字段，保留已有密文。读取失败时拒绝覆盖原配置。
function updatePreferences(action = 'status') {
  const file = configPath();
  const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { apis: [] };
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('配置格式错误');
  if (action !== 'status') {
    if (!['on', 'off', 'notify'].includes(action)) throw new Error('无效的更新选项');
    cfg.autoUpdateInstall = action === 'on';
    if (action !== 'off') cfg.autoUpdate = true;
    saveConfig(cfg);
  }
  return { autoUpdate: cfg.autoUpdate !== false, autoUpdateInstall: cfg.autoUpdateInstall === true };
}

// 添加API配置
function addApi({ name, baseUrl, apiKey, type = 'openai', group }) {
  const config = loadConfig();

  // 检查是否已存在
  const existing = config.apis.find(api => api.name === name);
  if (existing) {
    throw new Error(`API "${name}" already exists`);
  }

  const api = {
    id: Date.now().toString(),
    name,
    baseUrl: baseUrl.replace(/\/$/, ''), // 移除末尾斜杠
    apiKey,
    type, // openai, anthropic, custom
    group: group || undefined, // 分组（可选）
    createdAt: new Date().toISOString()
  };

  config.apis.push(api);
  saveConfig(config);

  return api;
}

// 列出所有API
function listApis() {
  const config = loadConfig();
  return config.apis;
}

// 获取单个API
function getApi(name) {
  const config = loadConfig();
  const api = config.apis.find(a => a.name === name);

  if (!api) {
    throw new Error(`API "${name}" not found`);
  }

  return api;
}

// 删除API
function removeApi(name) {
  const config = loadConfig();
  const index = config.apis.findIndex(a => a.name === name);

  if (index === -1) {
    throw new Error(`API "${name}" not found`);
  }

  config.apis.splice(index, 1);
  saveConfig(config);
}

// 更新API
function updateApi(name, updates) {
  const config = loadConfig();
  const api = config.apis.find(a => a.name === name);

  if (!api) {
    throw new Error(`API "${name}" not found`);
  }

  Object.assign(api, updates);
  saveConfig(config);

  return api;
}

module.exports = {
  configDir,
  configPath,
  loadConfig,
  saveConfig,
  saveChatPreference,
  updatePreferences,
  addApi,
  listApis,
  getApi,
  removeApi,
  updateApi
};
