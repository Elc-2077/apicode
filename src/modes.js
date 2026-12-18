/**
 * 运行模式（/mod）注册表：default（默认）/ auto（自动）/ plan（计划）。
 *
 *  - default：标准模式，危险操作逐条弹确认卡片。
 *  - auto：自动模式，所有工具调用自动批准（跳过确认），适合连续执行任务。
 *  - plan：计划模式，只读分析（read_file/list_dir/glob/grep/read_image/load_skill），
 *          所有危险工具（写文件/编辑/建目录/命令/编译/测试）一律拒绝，模型只输出实施计划。
 *
 * CLI / Agent / 工具层 / 配置共用同一份定义。
 */

const MODES = ['default', 'auto', 'plan'];

const MODES_META = {
  default: {
    id: 'default',
    name: 'default',
    desc: '标准模式：修改文件、执行命令等危险操作逐条确认后才执行'
  },
  auto: {
    id: 'auto',
    name: 'auto',
    desc: '自动模式：所有工具调用自动批准，无需逐条确认，适合连续执行批量任务'
  },
  plan: {
    id: 'plan',
    name: 'plan',
    desc: '计划模式：只读分析代码并给出实施计划，不改文件、不执行命令，确认后再切回执行'
  }
};

function normalizeMode(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (MODES.includes(v)) return v;
  if (v === 'normal' || v === 'standard' || v === 'ask' || v === 'default') return 'default';
  if (v === 'auto mode' || v === 'auto-mode' || v === 'automode' || v === 'yolo') return 'auto';
  if (v === 'plan mode' || v === 'plan-mode' || v === 'planmode' || v === '1') return 'plan';
  if (v === '2') return 'auto';
  if (v === '3') return 'default';
  return 'default';
}

function listModes() {
  return MODES.map(id => MODES_META[id]);
}

function nextMode(current) {
  const cur = normalizeMode(current);
  const i = MODES.indexOf(cur);
  return MODES[(i + 1) % MODES.length];
}

function isValidMode(value) {
  return MODES.includes(String(value == null ? '' : value).trim().toLowerCase());
}

module.exports = {
  MODES,
  MODES_META,
  normalizeMode,
  listModes,
  nextMode,
  isValidMode
};
