const updater = require('../updater');
const { updatePreferences } = require('../config');
const currentVersion = require('../../package.json').version;

const choices = [
  { id: 'check', name: '检查版本', desc: '查询 npm 最新版本，不下载安装' },
  { id: 'install', name: '立即更新', desc: '校验并全局安装最新版，重启后生效' },
  { id: 'notify', name: '仅提醒', desc: '发现新版本时在会话统计旁提示，手动安装' },
  { id: 'on', name: '自动更新', desc: '允许空闲时自动下载并全局安装，重启后生效' }
];

function createUpdateMenu(ui, config, isBusy) {
  let stop, closed = false, running = false;
  const controller = new AbortController();
  const disabled = () => process.env.APICODE_NO_AUTO_UPDATE === '1';
  const show = state => {
    if (!closed) ui.setSessionUpdate(updater.sessionUpdate(state, currentVersion));
  };

  function start() {
    if (closed) return;
    stop?.();
    stop = updater.watchUpdates({
      currentVersion, enabled: config.autoUpdate !== false,
      autoInstall: config.autoUpdateInstall === true,
      isBusy: () => running || isBusy(),
      onChange: update => ui.setSessionUpdate(update)
    });
  }

  async function open() {
    if (running || closed) return;
    const mode = disabled() || config.autoUpdate === false ? '后台检查已关闭'
      : config.autoUpdateInstall ? '自动更新' : '仅提醒';
    const meta = { kind: 'update', title: '版本更新', subtitle: `v${currentVersion} · ${mode}`, icon: '↑' };
    const choice = await ui.pickEffort(choices, 'check', meta);
    if (!choice || closed) return;
    if (choice.id === 'on' || choice.id === 'notify') {
      Object.assign(config, updatePreferences(choice.id));
      start();
      ui.showInfo('已保存 · ' + choice.name + (disabled() ? '（APICODE_NO_AUTO_UPDATE=1 正在禁用后台检查）' : ''));
      return;
    }

    const install = choice.id === 'install';
    running = true;
    stop?.();
    ui.setBusy(true, install ? '正在检查并更新' : '正在检查版本');
    try {
      const result = await updater.checkAndAutoUpdate({
        currentVersion, session: true, force: true, autoInstall: install,
        signal: controller.signal, onInstalling: show
      });
      if (closed) return;
      if (result.state) show(result.state);
      if (result.skipped) ui.showInfo('其他更新检查或安装正在进行，请稍后再试。');
      else if (!result.ok) ui.showError((install ? '更新失败 · ' : '检查失败 · ') + result.error);
      else if (result.updated) ui.showInfo(`v${result.latestVersion} 已安装，重启 apicode 后生效`);
      else if (result.updateAvailable) ui.showInfo(`发现新版本 v${result.latestVersion} · 输入 /update 选择“立即更新”`);
      else ui.showInfo(`当前 v${currentVersion}，已是最新版本`);
    } finally {
      running = false;
      if (!closed) {
        ui.setBusy(false);
        start();
      }
    }
  }
  function close() {
    closed = true;
    controller.abort();
    stop?.();
  }
  return { open, start, close };
}

module.exports = { createUpdateMenu };
