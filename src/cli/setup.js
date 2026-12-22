/**
 * 交互式配置 / 模型选择（从 bin/cli.js 拆出的设置流程）：
 * 居中排版工具、选择或添加 API、拉取并选择模型、/model 交互切换。
 */
const termkit = require('terminal-kit');
const term = termkit.terminal;
const { listApis, addApi, removeApi } = require('../config');
const { testConnection, queryApi, fetchSiteModels, fetchAnthropicModels, fetchModelsForConfig } = require('../api');
const { API_PRESETS } = require('../presets');
const uifx = require('../ui-fx');

// 缓存上一次 /model / 模型选择拉取到的模型列表，供按编号切换（跨模块共享）
let lastModelList = [];
function getLastModelList() { return lastModelList; }
function setLastModelList(list) { lastModelList = Array.isArray(list) ? list : []; }

function printCentered(lines) {
  const cols = term.width || 80;
  const pad = uifx.padWidth(lines, cols);
  const room = Math.max(8, cols - pad.length);
  lines.forEach((l) => console.log(pad + uifx.clipFor(l, room)));
  return pad;
}

/**
 * 居中打印一行提示（`请选择 (…)` 之类），与列表左边界对齐并裁到剩余列宽。
 * 提示行后面紧跟 inputField，光标就落在裁剪后的位置，不会跑到屏幕外。
 */
function printCenteredPrompt(pad, text, decorate) {
  const cols = term.width || 80;
  const room = Math.max(8, cols - pad.length);
  const body = uifx.clipFor(text, room);
  term(pad);
  term(decorate ? decorate(body) : body);
}

/**
 * 为已有配置选择模型
 */
async function selectModelForExisting(apiConfig) {
  term.clear();

  // 拉模型列表可能要几秒（站点慢时更久），显示一行静态等待提示，避免屏幕空着发呆
  const probe = await uifx.withLoader(
    '正在获取可用模型列表',
    () => fetchSiteModels(apiConfig.baseUrl, apiConfig.apiKey)
  );
  const models = probe.models;

  if (models.length === 0) {
    term.clear();
    uifx.printBrand('无法获取模型列表');
    uifx.outLine(uifx.T.err('✗ 无法从站点获取模型列表'));
    console.log();
    uifx.outLine(uifx.T.dim(`原因: ${probe.error || '未知'}`));
    console.log();
    uifx.outLine(uifx.T.warn('按任意键返回...'));
    await term.inputField({ cancelable: false }).promise;
    return await selectOrAddAPI();
  }

  term.clear();
  uifx.printBrand(`选择模型 · ${apiConfig.name}`);
  uifx.outLine(uifx.T.ok(`✓ 已获取站点可用模型（共 ${models.length} 个）`));
  console.log();

  // 整块居中：编号列与模型名列各自成列，块整体平移到屏幕中央
  const rows = models.map((m, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(m)}`);
  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择 (1-' + models.length + '): ', (s) => uifx.T.accent.bold(s));

  const response = await term.inputField({ cancelable: false }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (choice >= 1 && choice <= models.length) {
    return models[choice - 1];
  }

  return models[0];
}

/**
 * 选择或添加 API 配置
 */
async function selectOrAddAPI() {
  const apis = listApis();

  if (apis.length === 0) {
    term.clear();
    uifx.printBrand('添加 API 配置');
    uifx.outLine(uifx.T.warn('未找到已保存的 API 配置，请添加一个：'));
    console.log();
    return await addNewAPI();
  }

  term.clear();
  uifx.printBrand('选择一个 API 配置');

  const rows = [
    ...apis.map((api, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(api.name)} ${uifx.T.dim('— ' + api.baseUrl)}`),
    `  ${uifx.T.faint(String(apis.length + 1).padStart(2))}. ${uifx.T.text('添加新配置')}`,
    `  ${uifx.T.faint(String(apis.length + 2).padStart(2))}. ${uifx.T.text('删除配置')}`,
    `   ${uifx.T.faint('0')}. ${uifx.T.dim('退出')}`
  ];

  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择 (0-' + (apis.length + 2) + '): ', (s) => uifx.T.accent.bold(s));

  const response = await term.inputField({ cancelable: true }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (isNaN(choice) || choice === 0) {
    return null;
  }

  if (choice === apis.length + 1) {
    return await addNewAPI();
  }

  if (choice === apis.length + 2) {
    return await deleteAPI();
  }

  if (choice >= 1 && choice <= apis.length) {
    return apis[choice - 1];
  }

  return null;
}

/**
 * 删除 API 配置
 */
async function deleteAPI() {
  const apis = listApis();

  if (apis.length === 0) {
    term.clear();
    uifx.printBrand('删除 API 配置');
    uifx.outLine(uifx.T.err('没有可删除的配置'));
    await new Promise(resolve => setTimeout(resolve, 1500));
    return await selectOrAddAPI();
  }

  term.clear();
  uifx.printBrand('删除 API 配置');

  const rows = [
    ...apis.map((api, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(api.name)} ${uifx.T.dim('— ' + api.baseUrl)}`),
    `   ${uifx.T.faint('0')}. ${uifx.T.dim('返回')}`
  ];

  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择要删除的配置 (0-' + apis.length + '): ', (s) => uifx.T.warn.bold(s));

  const response = await term.inputField({ cancelable: true }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (isNaN(choice) || choice === 0) {
    return await selectOrAddAPI();
  }

  if (choice >= 1 && choice <= apis.length) {
    const api = apis[choice - 1];
    printCenteredPrompt(pad, `确认删除 "${api.name}"? (y/N): `, (s) => uifx.T.err.bold(s));
    const confirm = await term.inputField({ cancelable: false }).promise;

    if (confirm.toLowerCase() === 'y' || confirm.toLowerCase() === 'yes') {
      removeApi(api.name);
      console.log();
      uifx.outLine(uifx.T.ok(`✓ 已删除 "${api.name}"`));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  return await selectOrAddAPI();
}

/**
 * 选择服务商预设（自动填地址+协议），或选自定义手动填。
 * @returns {Promise<object|null>} 选中的预设，或 null（自定义）
 */
async function pickPreset() {
  term.clear();
  term(uifx.T.accent.bold('\n  ▌ 选择服务商 '));
  term(uifx.T.dim('（自动填好请求地址，省得手敲；也可选「自定义」自己填）\n\n'));

  API_PRESETS.forEach((p, i) => {
    const num = String(i + 1).padStart(2);
    term(uifx.T.faint(`  ${num}. `));
    term(uifx.T.text(p.name));
    term(uifx.T.dim(`  ${p.baseUrl}`));
    if (p.note) term(uifx.T.warn(`  ${p.note}`));
    term('\n');
  });

  term('\n');
  term(uifx.T.accent('   0. '));
  term(uifx.T.text('自定义（手动填写请求地址）\n\n'));

  term(uifx.T.accent(`请选择 (0-${API_PRESETS.length}，直接回车=自定义): `));
  const response = await term.inputField({ cancelable: false }).promise;
  term('\n');

  const choice = parseInt(response);
  if (!isNaN(choice) && choice >= 1 && choice <= API_PRESETS.length) {
    return API_PRESETS[choice - 1];
  }
  return null;
}

/**
 * 添加新的 API 配置
 */
async function addNewAPI() {
  while (true) {
    // 先选服务商（自动填地址+协议），或选自定义手动填
    const preset = await pickPreset();

    term.clear();

    // 品牌页头（lusion 风格：橙色竖块 + 粗体字标 + 细横线），替代原来的 ASCII 大 Logo。
    // 宽高一律按**显示列**算；这里全用 moveTo(x, y) 的**绝对行号**排版，
    // 只要有任意一行折行，下面的输入框就会整体盖错位置，所以每行都裁到终端宽度内。
    const cols = term.width || 80;
    const brand = uifx.brandLines({ title: '配置 API' });
    const brandPad = uifx.padWidth(brand, cols);
    const startX = brandPad.length + 1;
    const room = Math.max(8, cols - brandPad.length - 1);
    let y = 3;

    brand.forEach(line => {
      term.moveTo(startX, y++);
      term(uifx.clipFor(line, room));
    });

    y += 3;

    // 绘制圆角框：宽度不能超过终端（窄终端下列框会被折断），并左右各留 1 列余量
    const boxWidth = Math.min(60, Math.max(24, cols - 4));
    const boxStartX = Math.max(1, Math.floor((cols - boxWidth) / 2));

    // 站点名称输入框
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('站点名称'));
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const name = await term.inputField({
      cancelable: false,
      maxLength: boxWidth - 4
    }).promise;

    y += 5;

    // 请求地址输入框（选了预设就自动填好，可直接回车或再修改）
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('请求地址'));
    if (preset) {
      term(uifx.T.faint('  ← '));
      term(uifx.T.ok(preset.name));
      term(uifx.T.faint(preset.note ? `  ${preset.note}` : ''));
    }
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const baseUrl = await term.inputField({
      cancelable: false,
      maxLength: boxWidth - 4,
      default: preset ? preset.baseUrl : ''
    }).promise;

    y += 5;

    // API Key 输入框
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('API Key'));
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const apiKey = await term.inputField({
      echoChar: '*',
      cancelable: false,
      maxLength: boxWidth - 4
    }).promise;

    y += 4;

    // 检测：和 AURE 一样，GET /models 拉一次。拉到列表 = Key 有效 + 这就是可用模型（OpenAI 兼容）
    // 这段最多要发两次网络请求（/models 失败还会再验活一次），必须给进度反馈，
    // 否则屏幕上只挂着一行静态文字，用户分不清是在跑还是卡死了。
    // 官方 Anthropic 也支持 GET /v1/models；拿不到时退回这份兜底列表
    const ANTHROPIC_PRESET_MODELS = [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-sonnet-4-5',
      'claude-opus-4-1'
    ];

    let type = 'openai';
    let models = [];
    let probe = { models: [], error: null };

    await uifx.withLoader(
      '正在检测该站点可用模型',
      async () => {
        if (preset && preset.type === 'anthropic') {
          // 官方 Anthropic：先试 /v1/models 拿最新列表，失败再验活 + 预设兜底
          probe = await fetchAnthropicModels(baseUrl, apiKey);
          if (probe.models.length > 0) {
            type = 'anthropic';
            models = probe.models;
          } else {
            const anthropicTest = await testConnection(baseUrl, apiKey, 'anthropic');
            if (anthropicTest.status === 'ok') {
              type = 'anthropic';
              models = ANTHROPIC_PRESET_MODELS;
            } else {
              probe.error = anthropicTest.error || probe.error || 'Anthropic 接口验活失败';
            }
          }
        } else {
          probe = await fetchSiteModels(baseUrl, apiKey);
          if (probe.models.length > 0) {
            type = 'openai';
            models = probe.models;
          } else {
            // /models 拿不到：可能是 Anthropic 协议（x-api-key 鉴权），先试 /v1/models 再最小请求验活
            const anthropicProbe = await fetchAnthropicModels(baseUrl, apiKey);
            if (anthropicProbe.models.length > 0) {
              type = 'anthropic';
              models = anthropicProbe.models;
            } else {
              const anthropicTest = await testConnection(baseUrl, apiKey, 'anthropic');
              if (anthropicTest.status === 'ok') {
                type = 'anthropic';
                models = ANTHROPIC_PRESET_MODELS;
              }
            }
          }
        }
      },
      // 缩进到外框左边界：静态提示原地擦除用的是「回列首 + 擦整行」，
      // 带缩进才不会把左边框那一列擦掉。
      { indent: ' '.repeat(boxStartX) }
    );

    if (models.length === 0) {
      // 两条路都失败：把真实原因显示出来（401/403/超时/返回网页 等），不再只说「无法获取」
      term.moveTo(boxStartX, y);
      term(uifx.T.err.bold('✗ 检测失败: '));
      term(uifx.T.err(probe.error || '无法连接该站点'));

      y += 2;
      term.moveTo(boxStartX, y);
      term(uifx.T.warn('提示：确认 baseUrl 是 API 根地址（多数需带 /v1）、Key 正确、本地网络可直连该站点'));

      y += 2;
      term.moveTo(boxStartX, y);
      term(uifx.T.warn('按任意键返回重新填写...'));

      await term.inputField({ cancelable: false }).promise;
      continue; // 重新开始填写
    }

    term.moveTo(boxStartX, y);
    term(uifx.T.ok.bold('✓ 连接成功'));

    // 接口协议（决定用哪个端点/鉴权方式，不是模型）
    const detectedType = type === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容';
    y += 1;
    term.moveTo(boxStartX, y);
    term(uifx.T.dim(`接口协议: ${detectedType}  |  可用模型: ${models.length} 个`));
    y += 1;

    // 直接从站点列出的可用模型里选（和 AURE 一致：信任 /models 这份列表）
    const selectedModel = await selectFromModelList(models, `选择模型（${name} - 共 ${models.length} 个）`);

    if (!selectedModel) {
      // 用户放弃，重新填写
      continue;
    }

    // 保存配置
    const api = addApi({
      name: name,
      baseUrl: baseUrl,
      apiKey: apiKey,
      type: type
    });

    term.grabInput({ mouse: false });

    // 返回配置和选择的模型
    return { ...api, selectedModel };
  }
}

/**
 * 从「站点列出的可用模型」里选一个（和 AURE 一致：信任 /models 返回的列表，不逐个实调）
 * @returns {Promise<string|null>} 选中的模型，或 null（放弃）
 */
async function selectFromModelList(models, title) {
  term.clear();
  uifx.printBrand(title || '选择模型');

  const rows = models.map((m, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(m)}`);
  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, `请选择要使用的模型 (1-${models.length}): `, (s) => uifx.T.accent.bold(s));
  const choice = await term.inputField({ cancelable: false }).promise;
  const idx = parseInt(choice);
  term('\n\n');

  if (idx >= 1 && idx <= models.length) {
    return models[idx - 1];
  }
  return models[0];
}

/**
 * 绘制圆角框
 */
function drawRoundedBox(x, y, width, height) {
  const line = (s) => term(uifx.T.faint(s));
  // 顶部边框
  term.moveTo(x, y);
  line('╭');
  line('─'.repeat(width - 2));
  line('╮');

  // 中间内容区域
  for (let i = 1; i < height - 1; i++) {
    term.moveTo(x, y + i);
    line('│');
    term.moveTo(x + width - 1, y + i);
    line('│');
  }

  // 底部边框
  term.moveTo(x, y + height - 1);
  line('╰');
  line('─'.repeat(width - 2));
  line('╯');
}

/**
 * 选择模型
 */
async function selectModel(apiConfig) {
  term.clear();

  term.cyan('正在获取可用模型列表...\n\n');

  let models = [];
  let fromAPI = false;

  // 尝试从 API 获取实际模型列表
  try {
    const result = await queryApi(apiConfig);

    if (result.status === 'ok' && result.models && result.models.length > 0) {
      models = result.models.map(m => m.id || m).slice(0, 20); // 最多显示20个
      fromAPI = true;
      term.green('✓ 已获取站点可用模型\n\n');
    }
  } catch (error) {
    // 获取失败，使用默认列表
  }

  // 如果没有获取到，使用预设列表（根据 URL 和 type 智能判断）
  if (models.length === 0) {
    term.yellow('⚠ 无法获取模型列表，使用预设列表\n\n');

    // 智能判断：检查是否为 Anthropic 兼容接口
    const url = (apiConfig.baseUrl || '').toLowerCase();
    const isAnthropicAPI = apiConfig.type === 'anthropic' ||
                          url.includes('/anthropic') ||
                          url.includes('claude') ||
                          url.includes('anthropic.com');

    if (isAnthropicAPI) {
      // Anthropic 或 Anthropic 兼容接口
      models = [
        'claude-3-5-sonnet-20241022',
        'claude-3-5-sonnet-20240620',
        'claude-3-opus-20240229',
        'claude-3-sonnet-20240229',
        'claude-3-haiku-20240307'
      ];
    } else {
      // OpenAI 兼容接口
      models = [
        'gpt-4o',
        'gpt-4o-mini',
        'gpt-4-turbo',
        'gpt-4',
        'gpt-3.5-turbo',
        'deepseek-chat',
        'deepseek-coder'
      ];
    }
  }

  term.clear();
  const sourceText = fromAPI ? '(来自 API)' : '(预设列表)';
  term.cyan(`选择模型（${apiConfig.name} - 共 ${models.length} 个 ${sourceText}）：\n\n`);

  models.forEach((model, index) => {
    term(`  ${index + 1}. ${model}\n`);
  });

  term('\n');
  term.green('请选择 (1-' + models.length + '): ');

  const response = await term.inputField({ cancelable: false }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (choice >= 1 && choice <= models.length) {
    return models[choice - 1];
  }

  return models[0];
}

/**
 * 交互式选择模型：↑↓ 移动，回车确认，1-9 直接选，ESC 取消。
 * 运行菜单期间临时摘掉 REPL 的按键监听，避免与菜单抢按键，结束后再装回去。
 */
async function pickModelInteractive(config, engine, ui, keyHandler) {
  // 拉列表期间只显示一行静态提示；完成/失败都会把那一行擦干净再往下走
  term.eraseLine();
  term.column(1);
  const probe = await uifx.withLoader(
    '正在获取可用模型',
    () => fetchModelsForConfig(config)
  );
  const models = probe.models || [];
  if (models.length === 0) {
    ui.showError('无法获取模型列表: ' + (probe.error || '未知'));
    ui.showInfo('当前模型: ' + config.model + '（可用 /model <名称> 手动切换）');
    return;
  }
  lastModelList = models;

  const curIndex = Math.max(0, models.indexOf(config.model));
  const items = models.map((m, i) => `${i + 1}. ${m}` + (m === config.model ? '  (当前)' : ''));

  // 提示行：同一行先擦掉等待提示的残留，再居中打出提示。
  // 这条提示是最长的一行，窄终端下必须裁剪 —— 折行会把 singleColumnMenu 的行记账打乱。
  // 颜色码在量宽时会被剥掉，所以先拼彩色串、再整体裁一次即可（不能分两段各裁各的预算）。
  term.eraseLine();
  term.column(1);
  const hintText = '选择模型（↑↓ 移动，回车确认，1-9 直接选，ESC 取消）';
  const hintPad = uifx.padWidth([hintText, ...items]);
  console.log(hintPad + uifx.clipFor(
    uifx.T.accent.bold('选择模型') + uifx.T.dim('（↑↓ 移动，回车确认，1-9 直接选，ESC 取消）'),
    Math.max(8, (term.width || 80) - hintPad.length)
  ));

  // 暂停 REPL 按键监听，交给菜单，结束后恢复
  if (keyHandler) term.removeListener('key', keyHandler);
  let selected = null;
  try {
    const res = await term.singleColumnMenu(items, {
      selectedIndex: curIndex,
      cancelable: true,
      exitOnUnexpectedKey: true,
      // 菜单项不居中（列表很长，居中会左边界跳来跳去），但左边界与提示行对齐
      leftPadding: hintPad,
      selectedLeftPadding: hintPad.slice(0, Math.max(0, hintPad.length - 2)) + '▶ '
    }).promise;

    if (res && !res.canceled && res.unexpectedKey === undefined) {
      selected = res.selectedIndex;
    } else if (res && /^[0-9]$/.test(res.unexpectedKey || '')) {
      const n = Number(res.unexpectedKey);
      if (n >= 1 && n <= models.length) selected = n - 1;
    }
  } finally {
    term.grabInput({ mouse: false });
    if (keyHandler) term.on('key', keyHandler);
  }

  if (selected === null || selected === undefined) {
    ui.showInfo('已取消，仍使用: ' + config.model);
    return;
  }

  const target = models[selected];
  engine.switchModel(target);
  config.model = target;
  ui.config.model = target;
  ui.showInfo('已切换到模型: ' + target);
}
module.exports = {
  printCentered, printCenteredPrompt, selectModelForExisting, selectOrAddAPI, deleteAPI, pickPreset,
  addNewAPI, selectFromModelList, drawRoundedBox, selectModel, pickModelInteractive,
  getLastModelList, setLastModelList
};
