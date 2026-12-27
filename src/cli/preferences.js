'use strict';
const fs = require('node:fs');
const {configPath} = require('../config');
const {normalizeMode} = require('../modes');
const {normalizeReasoningEffort} = require('../reasoning');

// 两个进程只交换这两项偏好。忽略写入中的文件，不能因解析失败而退出计划模式。
function watchPreferences(current, apply, busy = () => false) {
  const file = configPath();
  function refresh() {
    if (busy()) return;
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;
    const nextMode = normalizeMode(cfg.mode);
    const nextEffort = normalizeReasoningEffort(cfg.reasoningEffort);
    const changes = {};
    // 与本进程实际状态比较，避免两端在同一个轮询周期内来回切换后漏掉最后一次修改。
    if (normalizeMode(current.mode) !== nextMode) changes.mode = nextMode;
    if (normalizeReasoningEffort(current.reasoningEffort) !== nextEffort) changes.effort = nextEffort;
    if (changes.mode || changes.effort) apply(changes);
  }
  fs.watchFile(file, {interval:400, persistent:false}, refresh);
  return {refresh, close:() => fs.unwatchFile(file, refresh)};
}

function syncTerminal(engine, ui, config, busy) {
  return watchPreferences(config, ({mode, effort}) => {
    if (effort && effort !== engine.getReasoningEffort()) {
      engine.setReasoningEffort(effort);
      config.reasoningEffort = effort;
      ui.setReasoningEffort?.(effort);
    }
    if (mode && mode !== engine.getMode()) {
      engine.setMode(mode);
      config.mode = mode;
      ui.setMode?.(mode);
      ui.showInfo('已同步运行模式 · ' + mode + (mode === 'auto' ? '（自动允许写入和命令）' : ''));
    }
  }, busy);
}

module.exports = {watchPreferences, syncTerminal};
