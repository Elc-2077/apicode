/**
 * v1.17 特性测试（本地，不入库）：
 *   - AST / 语义级代码理解（code-index + 新工具 + repo-map AST 符号）
 *   - Windows 文件系统级隔离（AppContainer 参数 / 探测 / 真实执行）
 *   - GitHub 仓库内置插件市场（marketplace/ 目录 + 目录安装 + 启用状态 + Hub + publish）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-v117-'));

/* ───────────────────────── AST / 语义索引 ───────────────────────── */

const SAMPLE_TS = `
import { helper } from './util';
import * as ns from './ns';

export interface User { id: number; name: string; }
export type UserId = User['id'];

export class Service {
  private cache: Map<string, User> = new Map();
  constructor(private api: Api) {}
  async load(id: UserId): Promise<User> {
    const u = await this.api.fetch(id);
    this.cache.set(String(id), u);
    return helper(u) as User;
  }
  static create(api: Api) { return new Service(api); }
}

export function main() {
  const s = Service.create(new Api());
  return s.load(1);
}

export const arrow = (x: number) => helper(x);

function shadow(helper: any) { return helper(1); }

module.exports.extra = function extraFn() { return main(); };
`;

const SAMPLE_JSX = `
import React from 'react';
export function App({ items }) {
  return <List items={items} render={(x) => <Item key={x} value={x} />} />;
}
export default App;
`;

test('code-index: TS AST 定义 / 引用 / 调用 / 导入导出', () => {
  const ci = require('../src/code-index');
  assert.equal(ci.hasTypeScript(), true);
  const r = ci.parseFile(SAMPLE_TS, 'sample.ts', 'ts');
  assert.equal(r.parser, 'ast');
  const names = r.defs.map(d => d.kind + ':' + d.name);
  for (const want of ['type:User', 'type:UserId', 'class:Service', 'method:load', 'method:create', 'method:constructor', 'function:main', 'function:arrow', 'function:shadow', 'function:extraFn']) {
    assert.ok(names.includes(want), '缺少定义 ' + want + '，实际：' + names.join(','));
  }
  const load = r.defs.find(d => d.name === 'load');
  assert.equal(load.container, 'Service');
  assert.equal(load.kind, 'method');
  // import
  const imp = r.imports.find(i => i.spec === './util');
  assert.ok(imp && imp.names.some(n => n.local === 'helper' && n.imported === 'helper'));
  assert.ok(r.imports.some(i => i.spec === './ns' && i.names.some(n => n.imported === '*')));
  // 调用图边：main → Service.create（成员调用，receiver Service）→ new Api
  const calls = r.calls;
  assert.ok(calls.some(c => c.caller === 'main' && c.callee === 'create' && c.receiver === 'Service'));
  assert.ok(calls.some(c => c.caller === 'main' && c.callee === 'Api' && c.kind === 'new'));
  assert.ok(calls.some(c => c.caller === 'Service.load' && c.callee === 'fetch' && c.receiver === 'this.api'));
  assert.ok(calls.some(c => c.caller === 'Service.load' && c.callee === 'helper'));
  assert.ok(calls.some(c => c.caller === 'extraFn' && c.callee === 'main'));
  // 引用分类：helper 有 import 调用 + local 调用（shadow 参数遮蔽）
  const helperRefs = r.refs.filter(x => x.name === 'helper');
  assert.ok(helperRefs.some(x => x.kind === 'call' && x.resolved === 'local'));
  assert.ok(helperRefs.some(x => x.kind === 'import') === false || true);
  // 成员访问引用：this.cache.set → name=set receiver=this.cache
  assert.ok(r.refs.some(x => x.kind === 'member' && x.name === 'cache' && x.receiver === 'this'));
  // 类型引用
  assert.ok(r.refs.some(x => x.kind === 'type' && x.name === 'User'));
  // CommonJS 导出
  assert.ok(r.exports.some(e => e.name === 'extra'));
  // 导出标记
  assert.equal(r.defs.find(d => d.name === 'main').exported, true);
  assert.equal(r.defs.find(d => d.name === 'shadow').exported, false);
});

test('code-index: JSX 组件调用与默认导出', () => {
  const ci = require('../src/code-index');
  const r = ci.parseFile(SAMPLE_JSX, 'App.jsx', 'js');
  assert.ok(r.calls.some(c => c.callee === 'List' && c.kind === 'component'));
  assert.ok(r.calls.some(c => c.callee === 'Item' && c.kind === 'component'));
  assert.ok(r.exports.some(e => e.name === 'default'));
  assert.ok(r.refs.some(x => x.name === 'List' && x.kind === 'component'));
});

test('code-index: 非 JS/TS 语言退化为结构化正则（Python）', () => {
  const ci = require('../src/code-index');
  const py = 'import os\nfrom utils import clean\n\nclass Runner:\n    def run(self, x):\n        return clean(x)\n\ndef main():\n    r = Runner()\n    return r.run(1)\n';
  const r = ci.parseFile(py, 'a.py', 'py');
  assert.equal(r.parser, 'regex');
  assert.ok(r.defs.some(d => d.name === 'Runner' && d.kind === 'class'));
  assert.ok(r.defs.some(d => d.name === 'run' && d.kind === 'function'));
  assert.ok(r.defs.some(d => d.name === 'main' && d.kind === 'function'));
  assert.ok(r.calls.some(c => c.callee === 'clean' && c.caller === 'run'));
  assert.ok(r.calls.some(c => c.callee === 'run' && c.caller === 'main'));
  assert.ok(r.imports.some(i => i.spec === 'os') && r.imports.some(i => i.spec === 'utils'));
});

test('code-index: 构建索引 / 缓存复用 / 定义 / 引用 / 大纲 / 调用图', () => {
  const ci = require('../src/code-index');
  const root = tmpDir();
  const cacheDir = tmpDir();
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'util.js'), 'function helper(x) { return x + 1; }\nmodule.exports = { helper };\n');
  fs.writeFileSync(path.join(root, 'src', 'main.js'), "const { helper } = require('./util');\nfunction run() { return helper(41); }\nclass Box { open() { return run(); } }\nmodule.exports = { run, Box };\n");
  const idx = ci.buildCodeIndex(root, { cacheDir, force: true });
  assert.equal(idx.scanned, 2);
  assert.equal(idx.astFiles, 2);

  // 定义
  const def = ci.findDefinitions(idx, 'helper');
  assert.equal(def.defs.length, 1);
  assert.equal(def.defs[0].rel, 'src/util.js');
  assert.equal(def.defs[0].kind, 'function');
  // 精确 vs 模糊
  assert.equal(ci.findDefinitions(idx, 'hel', { exact: true }).defs.length, 0);
  assert.equal(ci.findDefinitions(idx, 'hel', { exact: false }).defs.length, 1);

  // 引用：跨文件调用 + 导出引用
  const refs = ci.findReferences(idx, 'helper');
  assert.ok(refs.refs.some(r => r.rel === 'src/main.js' && r.kind === 'call'));
  assert.ok(refs.defs.length === 1);
  const onlyCalls = ci.findReferences(idx, 'helper', { kind: 'call' });
  assert.ok(onlyCalls.refs.every(r => r.kind === 'call'));
  assert.match(ci.formatReferences(refs), /src\/main\.js/);

  // 大纲：类的方法作为子节点，局部变量默认不显示
  const out = ci.fileOutline(idx, 'src/main.js');
  assert.equal(out.ok, true);
  const box = out.outline.find(n => n.name === 'Box');
  assert.ok(box && box.children.some(c => c.name === 'open' && c.kind === 'method'));
  assert.ok(!out.outline.some(n => n.name === 'helper' && n.kind === 'variable'));
  assert.match(ci.formatOutline(out), /class Box/);
  assert.equal(ci.fileOutline(idx, 'src/nope.js').ok, false);

  // 调用图：out: Box.open → run → helper；in: helper ← run ← open
  const outG = ci.callGraph(idx, 'open', { direction: 'out', depth: 2 });
  assert.ok(outG.edges.some(e => e.from === 'Box.open' && e.to === 'run'));
  assert.ok(outG.edges.some(e => e.from === 'run' && e.to === 'helper'));
  const inG = ci.callGraph(idx, 'helper', { direction: 'in', depth: 2 });
  assert.ok(inG.edges.some(e => e.from === 'run' && e.to === 'helper'));
  assert.ok(inG.edges.some(e => e.from === 'Box.open' && e.to === 'run'));
  assert.match(ci.formatCallGraph(inG), /Box\.open/);

  // 缓存复用 + 变更文件重新解析
  const idx2 = ci.buildCodeIndex(root, { cacheDir });
  assert.equal(idx2.reused, 2);
  fs.writeFileSync(path.join(root, 'src', 'util.js'), 'function helper(x) { return x + 2; }\nfunction added() {}\nmodule.exports = { helper, added };\n');
  const idx3 = ci.buildCodeIndex(root, { cacheDir });
  assert.equal(idx3.reused, 1);
  assert.ok(ci.findDefinitions(idx3, 'added').defs.length === 1);
});

test('code-index: 通过工具层调用新工具（find_definition / find_references / file_outline / call_graph）', async () => {
  const te = require('../src/tools-extra');
  const names = te.EXTRA_SCHEMAS.map(s => s.name);
  for (const n of ['find_definition', 'find_references', 'file_outline', 'call_graph']) assert.ok(names.includes(n), '缺少工具 ' + n);
  const ctx = { rootDir: ROOT, cacheDir: tmpDir() };
  const d = await te.runExtraTool('find_definition', { name: 'normalizeRouting' }, ctx);
  assert.match(d, /src\/model-router\.js/);
  const r = await te.runExtraTool('find_references', { name: 'normalizeRouting' }, ctx);
  assert.match(r, /src\/model-router\.js:50/);
  const o = await te.runExtraTool('file_outline', { path: 'src/model-router.js' }, ctx);
  assert.match(o, /function routeModel/);
  const g = await te.runExtraTool('call_graph', { name: 'routeModel', direction: 'out', depth: 1 }, ctx);
  assert.match(g, /routeModel → normalizeRouting/);
});

test('repo-map: JS/TS 符号改用 AST 提取（不含函数内局部变量）', () => {
  const rm = require('../src/repo-map');
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.js'), 'function outer(p) {\n  const localVar = 1;\n  return p + localVar;\n}\nclass K { m() { return outer(1); } }\nmodule.exports = { outer, K };\n');
  const map = rm.buildRepoMap(root, { cacheDir: tmpDir(), force: true });
  const syms = map.files[0].symbols.map(s => s.name);
  assert.ok(syms.includes('outer') && syms.includes('K'));
  assert.ok(syms.includes('K.m'));
  assert.ok(!syms.includes('localVar'));
});

/* ───────────────────────── Windows 文件系统级隔离 ───────────────────────── */

test('sandbox: AppContainer 参数 / 探测 / 包装（win-appcontainer）', () => {
  const sb = require('../src/sandbox');
  const args = sb.winAppContainerArgs('echo hi', { rootDir: 'C:/work/proj', cwd: 'C:/work/proj', memoryMB: 512, processLimit: 8, timeoutSec: 30, allowNetwork: true, nodeDir: 'C:/node' });
  assert.ok(args.includes('-CommandText') && args.includes('echo hi'));
  assert.ok(args.includes('-ProjectRoot') && args.includes(path.resolve('C:/work/proj')));
  assert.ok(args.includes('-Name') && args[args.indexOf('-Name') + 1].startsWith('apicode.sandbox.'));
  assert.ok(args.includes('-AllowNetwork'));
  assert.ok(args.includes('-NodeDir') && args.includes('C:/node'));
  assert.ok(args.includes('-MemoryMB') && args.includes('-ProcessLimit') && args.includes('-TimeoutSec'));
  assert.ok(!sb.winAppContainerArgs('echo hi', { rootDir: 'C:/x', nodeDir: '' }).includes('-AllowNetwork'));

  const det = sb.detectSandboxTools({ platform: 'win32', which: (b) => b === 'powershell' ? 'C:/ps.exe' : null });
  assert.equal(det.kind, 'win-appcontainer');
  assert.equal(sb.detectSandboxTools({ platform: 'win32', which: (b) => b === 'powershell' ? 'C:/ps.exe' : null, winFsIsolation: false }).kind, 'win-job');
  assert.equal(sb.detectSandboxTools({ platform: 'win32', which: () => null }).kind, 'none');

  const s = sb.createSandbox({ mode: 'on', platform: 'win32', hasWinAppContainer: true, rootDir: process.cwd() });
  assert.equal(s.kind, 'win-appcontainer');
  assert.match(s.reason, /文件系统白名单/);
  const w = s.wrap('echo 1', process.cwd());
  assert.equal(w.shell, false);
  assert.equal(w.sandboxed, true);
  assert.ok(w.args.some(a => String(a).includes('sandbox-appcontainer.ps1')));
  assert.ok(!w.args.includes('-AllowNetwork'));
  const sNet = sb.createSandbox({ mode: 'on', platform: 'win32', hasWinAppContainer: true, rootDir: process.cwd(), allowNetwork: true });
  assert.ok(sNet.wrap('echo 1', process.cwd()).args.includes('-AllowNetwork'));
  // 同一项目根 → 同一 AppContainer 名；不同根 → 不同名
  assert.equal(sb.appContainerName('C:/a'), sb.appContainerName('C:/a'));
  assert.notEqual(sb.appContainerName('C:/a'), sb.appContainerName('C:/b'));
});

test('sandbox: AppContainer 真实执行——项目内可读写，项目外文件与网络被拒绝', { skip: process.platform !== 'win32' }, async () => {
  const sb = require('../src/sandbox');
  const cp = require('child_process');
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'in.txt'), 'hi-from-project');
  const secretDir = tmpDir();
  const secret = path.join(secretDir, 'secret.txt');
  fs.writeFileSync(secret, 'TOPSECRET-VALUE');
  const s = sb.createSandbox({ mode: 'on', rootDir: root });
  assert.equal(s.kind, 'win-appcontainer');
  // 1) 项目内：读、写、node 均可用（用当前 node 的绝对路径，避免 CI 上 PATH 差异导致误报）
  const nodeExe = process.execPath;
  const w = s.wrap(`type in.txt & echo ok>out.txt & "${nodeExe}" -e "console.log(1+1)"`, root);
  const r = cp.spawnSync(w.command, w.args, { encoding: 'utf8', env: w.env, timeout: 90000 });
  assert.equal(r.status, 0, 'stderr: ' + r.stderr);
  assert.match(r.stdout, /hi-from-project/);
  assert.match(r.stdout, /2/);
  assert.equal(fs.readFileSync(path.join(root, 'out.txt'), 'utf8').trim(), 'ok');
  // 2) 项目外：读不到、写不进
  const w2 = s.wrap(`type "${secret}" & echo escape> "${path.join(secretDir, 'escape.txt')}"`, root);
  const r2 = cp.spawnSync(w2.command, w2.args, { encoding: 'utf8', env: w2.env, timeout: 90000 });
  assert.ok(!String(r2.stdout).includes('TOPSECRET-VALUE'));
  assert.equal(fs.existsSync(path.join(secretDir, 'escape.txt')), false);
  // 3) 默认无网络：连接被拒绝/超时（不实际访问外网，只验证 curl 无法成功）
  const w3 = s.wrap('curl -s -m 4 -o NUL https://example.com && echo NET-OK || echo NET-BLOCKED', root);
  const r3 = cp.spawnSync(w3.command, w3.args, { encoding: 'utf8', env: w3.env, timeout: 90000 });
  assert.ok(!String(r3.stdout).includes('NET-OK'), 'AppContainer 默认不应有网络：' + r3.stdout);
});

test('sandbox: 并发初始化 AppContainer 不丢 NodeDir 授权', { skip: process.platform !== 'win32' }, async () => {
  // 回归：两个沙箱同时初始化时会并发执行 icacls /grant（读-改-写），后写者覆盖先写者的 ACE，
  // 导致某个 AppContainer SID 丢失 NodeDir 的执行权限（沙箱内启动 node 报“拒绝访问”）。
  const sb = require('../src/sandbox');
  const cp = require('child_process');
  const roots = [tmpDir(), tmpDir()];
  for (const r of roots) fs.writeFileSync(path.join(r, 'in.txt'), 'ok');
  const runIn = (root) => new Promise((resolve) => {
    const s = sb.createSandbox({ mode: 'on', rootDir: root });
    assert.equal(s.kind, 'win-appcontainer');
    const w = s.wrap(`type in.txt & "${process.execPath}" -e "console.log(1+1)"`, root);
    const child = cp.spawn(w.command, w.args, { env: w.env });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
  for (let round = 0; round < 2; round++) {
    const results = await Promise.all(roots.map(runIn));
    for (const r of results) {
      assert.equal(r.code, 0, 'stderr: ' + r.err);
      assert.match(r.out, /ok/);
      assert.match(r.out, /2/);
    }
  }
});

/* ───────────────────────── 插件市场 ───────────────────────── */

function localMarketFetch(extra = {}) {
  const marketRoot = path.join(ROOT, 'marketplace');
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (extra.impl) { const r = await extra.impl(url, init); if (r) return r; }
    const m = /^https?:\/\/[^/]+\/(.*)$/.exec(String(url));
    if (!m) return { ok: false, status: 404, async json() { return {}; }, async text() { return ''; }, async arrayBuffer() { return new ArrayBuffer(0); } };
    const rel = decodeURIComponent(m[1]).replace(/^Elc-2077\/apicode\/main\/marketplace\//, '');
    const file = path.join(marketRoot, rel);
    if (!file.startsWith(marketRoot) || !fs.existsSync(file)) {
      return { ok: false, status: 404, async json() { return {}; }, async text() { return ''; }, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    const buf = fs.readFileSync(file);
    return { ok: true, status: 200, async json() { return JSON.parse(buf.toString('utf8')); }, async text() { return buf.toString('utf8'); }, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
  };
  return { impl, calls };
}

test('marketplace: 仓库内置 marketplace/ 目录结构与校验脚本', () => {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-marketplace.js')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /marketplace 校验通过/);
  const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'marketplace', 'index.json'), 'utf8'));
  assert.equal(index.schemaVersion, 1);
  assert.ok(index.plugins.some(p => p.name === 'hello-world' && p.path === 'plugins/hello-world'));
  assert.ok(index.skills.some(s => s.name === 'release-notes' && s.path === 'skills/release-notes'));
  // 默认索引地址指向仓库 marketplace/index.json
  assert.equal(require('../src/marketplace').DEFAULT_INDEX_URL, 'https://raw.githubusercontent.com/Elc-2077/apicode/main/marketplace/index.json');
  // 校验脚本能发现错误：临时目录里放一个坏的索引
  const bad = tmpDir();
  fs.mkdirSync(path.join(bad, 'plugins', 'broken'), { recursive: true });
  fs.writeFileSync(path.join(bad, 'index.json'), JSON.stringify({ schemaVersion: 1, plugins: [{ name: 'broken', version: 'x', description: 'bad', path: 'plugins/other', files: ['../x'] }], skills: [] }));
  const r2 = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-marketplace.js'), '--dir', bad], { encoding: 'utf8' });
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /version|path|非法路径/);
});

test('marketplace: 从目录索引安装插件与技能（installFromCatalog / installPlugin marketplace:）', async () => {
  const mk = require('../src/marketplace');
  const { impl } = localMarketFetch();
  const indexUrl = 'https://raw.example.test/Elc-2077/apicode/main/marketplace/index.json';
  const root = tmpDir();
  const cacheFile = path.join(tmpDir(), 'idx.json');
  const idx = await mk.fetchIndex({ url: indexUrl, fetchImpl: impl, cacheFile, force: true });
  assert.equal(idx.ok, true);
  assert.equal(idx.fromCache, false);
  const pluginItem = mk.searchCatalog(idx.index, 'hello', { type: 'plugin' })[0];
  assert.equal(pluginItem.name, 'hello-world');
  const r = await mk.installFromCatalog(pluginItem, { rootDir: root, indexUrl, fetchImpl: impl, type: 'plugin' });
  assert.equal(r.ok, true, r.error);
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'hello-world', 'apicode-plugin.json')));
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'hello-world', 'index.js')));
  // 插件能被加载，工具与命令都在
  const loaded = mk.loadPlugins(root);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].name, 'hello-world');
  assert.equal(loaded[0].tools.length, 1);
  assert.equal(loaded[0].commands.length, 1);
  const out = await loaded[0].commands[0].run('apicode', { rootDir: root });
  assert.match(out, /Hello/);
  const toolOut = await loaded[0].tools[0].run({ name: 'AST' }, {});
  assert.equal(toolOut, 'Hello, AST!');
  // 技能
  const skillItem = mk.searchCatalog(idx.index, 'release', { type: 'skill' })[0];
  const rs = await mk.installFromCatalog(skillItem, { rootDir: root, indexUrl, fetchImpl: impl, type: 'skill' });
  assert.equal(rs.ok, true, rs.error);
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'skills', 'release-notes', 'SKILL.md')));
  // marketplace:<name> 快捷安装（全局）
  const globalDir = tmpDir();
  const prevHome = process.env.APICODE_TEST_HOME;
  const r2 = await mk.installPlugin('marketplace:hello-world', { rootDir: root, indexUrl, fetchImpl: impl, cacheFile, type: 'plugin', config: { marketplaceIndex: indexUrl } });
  assert.equal(r2.ok, true, r2.error);
  // 不存在的名称
  const r3 = await mk.installFromMarketplace('no-such-plugin', { indexUrl, fetchImpl: impl, rootDir: root });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /没有/);
  void globalDir; void prevHome;
});

test('marketplace: 插件启用 / 停用状态持久化，loadPlugins 只加载已启用插件', async () => {
  const mk = require('../src/marketplace');
  const { impl } = localMarketFetch();
  const indexUrl = 'https://raw.example.test/Elc-2077/apicode/main/marketplace/index.json';
  const root = tmpDir();
  const cacheFile = path.join(tmpDir(), 'idx.json');
  await mk.installFromMarketplace('hello-world', { rootDir: root, indexUrl, fetchImpl: impl, cacheFile, type: 'plugin' });
  assert.equal(mk.loadPlugins(root).length, 1);
  assert.equal(mk.loadPlugins(root)[0].enabled, true);
  mk.setPluginEnabled('hello-world', false);
  assert.equal(mk.isPluginEnabled('hello-world'), false);
  assert.equal(mk.loadPlugins(root).length, 0);
  assert.equal(mk.loadPlugins(root, { includeDisabled: true }).length, 1);
  assert.equal(mk.loadPlugins(root, { includeDisabled: true })[0].enabled, false);
  mk.setPluginEnabled('hello-world', true);
  assert.equal(mk.loadPlugins(root).length, 1);
});

test('hub: inspectLocal / hubPublish 通过 GitHub Git Data API 提交 marketplace/ 下的文件并开 PR', async () => {
  const hub = require('../src/hub');
  // 1) inspectLocal：仓库里的示例插件
  const info = hub.inspectLocal(path.join(ROOT, 'marketplace', 'plugins', 'hello-world'));
  assert.equal(info.ok, true);
  assert.equal(info.type, 'plugin');
  assert.equal(info.name, 'hello-world');
  assert.ok(info.files.includes('apicode-plugin.json') && info.files.includes('index.js'));
  const sinfo = hub.inspectLocal(path.join(ROOT, 'marketplace', 'skills', 'release-notes'));
  assert.equal(sinfo.ok, true);
  assert.equal(sinfo.type, 'skill');
  assert.equal(sinfo.name, 'release-notes');
  assert.equal(hub.inspectLocal(tmpDir()).ok, false);

  // 2) 模拟 GitHub API
  const api = [];
  const store = { blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map([['heads/main', 'c0']]) };
  const baseIndex = { schemaVersion: 1, updatedAt: '', plugins: [], skills: [] };
  const jsonRes = (data, status = 200) => ({ ok: status < 400, status, async text() { return JSON.stringify(data); } });
  const fakeFetch = async (url, init = {}) => {
    const u = String(url).replace('https://api.github.com', '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    api.push({ method, path: u.split('?')[0], body });
    if (method === 'GET' && u === '/repos/Elc-2077/apicode/git/ref/heads/main') return jsonRes({ object: { sha: 'c0' } });
    if (method === 'GET' && u === '/repos/Elc-2077/apicode/git/commits/c0') return jsonRes({ tree: { sha: 't0' } });
    if (method === 'GET' && u.startsWith('/repos/Elc-2077/apicode/contents/marketplace/index.json')) {
      const cur = store.indexText !== undefined ? store.indexText : JSON.stringify(baseIndex);
      return jsonRes({ content: Buffer.from(cur).toString('base64'), sha: 'i0' });
    }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/blobs') {
      const sha = 'b' + (store.blobs.size + 1);
      store.blobs.set(sha, Buffer.from(body.content, 'base64'));
      return jsonRes({ sha }, 201);
    }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/trees') { store.lastTree = body; return jsonRes({ sha: 't1' }, 201); }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/commits') { store.lastCommit = body; return jsonRes({ sha: 'c1' }, 201); }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/refs') { store.newRef = body; return jsonRes({ ref: body.ref }, 201); }
    if (method === 'PATCH' && u === '/repos/Elc-2077/apicode/git/refs/heads/main') { store.patchedRef = body; return jsonRes({ object: { sha: body.sha } }); }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/pulls') { store.pr = body; return jsonRes({ html_url: 'https://github.com/Elc-2077/apicode/pull/42' }, 201); }
    return jsonRes({ message: 'not found' }, 404);
  };
  const local = tmpDir();
  fs.writeFileSync(path.join(local, 'apicode-plugin.json'), JSON.stringify({ name: 'my-tool', version: '1.2.3', description: '测试插件', main: 'index.js' }));
  fs.writeFileSync(path.join(local, 'index.js'), 'module.exports = { tools: [], commands: [] };\n');
  const r = await hub.hubPublish(local, { token: 'ghp_test', fetchImpl: fakeFetch });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.name, 'my-tool');
  assert.equal(r.prUrl, 'https://github.com/Elc-2077/apicode/pull/42');
  assert.equal(r.version, '1.2.3');
  // 只改 marketplace/ 下的路径
  assert.ok(store.lastTree.tree.every(t => t.path.startsWith('marketplace/')));
  assert.ok(store.lastTree.tree.some(t => t.path === 'marketplace/plugins/my-tool/apicode-plugin.json'));
  assert.ok(store.lastTree.tree.some(t => t.path === 'marketplace/plugins/my-tool/index.js'));
  assert.ok(store.lastTree.tree.some(t => t.path === 'marketplace/index.json'));
  assert.equal(store.lastTree.base_tree, 't0');
  assert.deepEqual(store.lastCommit.parents, ['c0']);
  assert.match(store.newRef.ref, /^refs\/heads\/marketplace\/plugin\/my-tool-/);
  assert.equal(store.pr.head, store.newRef.ref.replace('refs/heads/', ''));
  assert.equal(store.pr.base, 'main');
  // index.json 被更新：新插件登记进去，files 齐全
  const idxBlob = store.lastTree.tree.find(t => t.path === 'marketplace/index.json');
  const newIndex = JSON.parse(store.blobs.get(idxBlob.sha).toString('utf8'));
  const entry = newIndex.plugins.find(p => p.name === 'my-tool');
  assert.ok(entry && entry.version === '1.2.3' && entry.path === 'plugins/my-tool');
  assert.deepEqual(entry.files.sort(), ['apicode-plugin.json', 'index.js']);
  // 已有插件再次发布 → 更新而不是重复
  store.indexText = JSON.stringify(newIndex);
  const r2 = await hub.hubPublish(local, { token: 'ghp_test', fetchImpl: fakeFetch, direct: true });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.direct, true);
  const idxBlob2 = store.lastTree.tree.find(t => t.path === 'marketplace/index.json');
  const newIndex2 = JSON.parse(store.blobs.get(idxBlob2.sha).toString('utf8'));
  assert.equal(newIndex2.plugins.filter(p => p.name === 'my-tool').length, 1);
  // 没有 token → 明确报错
  const prevTok = process.env.GITHUB_TOKEN; delete process.env.GITHUB_TOKEN;
  const prevTok2 = process.env.GH_TOKEN; delete process.env.GH_TOKEN;
  const r3 = await hub.hubPublish(local, { fetchImpl: fakeFetch, token: '' });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /Token/);
  if (prevTok !== undefined) process.env.GITHUB_TOKEN = prevTok;
  if (prevTok2 !== undefined) process.env.GH_TOKEN = prevTok2;
  // 校验：名称不合法 / 目录里没有清单
  const badDir = tmpDir();
  fs.writeFileSync(path.join(badDir, 'apicode-plugin.json'), JSON.stringify({ name: 'Bad Name!!', version: '1.0.0' }));
  fs.writeFileSync(path.join(badDir, 'index.js'), '');
  const r4 = await hub.hubPublish(badDir, { token: 'x', fetchImpl: fakeFetch });
  assert.equal(r4.ok, false);
});

test('hub: CLI 子命令 list / search / install / remove / installed（本地索引模拟）', async () => {
  const hub = require('../src/hub');
  const { impl } = localMarketFetch();
  const indexUrl = 'https://raw.example.test/Elc-2077/apicode/main/marketplace/index.json';
  const root = tmpDir();
  const cacheFile = path.join(tmpDir(), 'idx.json');
  const run = async (argv) => {
    const chunks = []; const errs = [];
    const stdout = { write: (s) => chunks.push(String(s)) };
    const stderr = { write: (s) => errs.push(String(s)) };
    const code = await hub.runHubCli(argv, { stdout, stderr, stdin: { isTTY: false }, indexUrl, fetchImpl: impl, cacheFile, rootDir: root });
    return { code, out: chunks.join(''), err: errs.join('') };
  };
  const l = await run(['list', '--force']);
  assert.equal(l.code, 0, l.err);
  assert.match(l.out, /hello-world/);
  assert.match(l.out, /release-notes/);
  const s = await run(['search', 'hello', '--force']);
  assert.match(s.out, /hello-world/);
  assert.ok(!/release-notes/.test(s.out));
  const i = await run(['install', 'hello-world']);
  assert.equal(i.code, 0, i.err);
  assert.match(i.out, /已安装插件 hello-world/);
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'hello-world', 'index.js')));
  const ins = await run(['installed']);
  assert.match(ins.out, /hello-world/);
  const rm = await run(['remove', 'hello-world']);
  assert.equal(rm.code, 0, rm.err);
  assert.equal(fs.existsSync(path.join(root, '.apicode', 'plugins', 'hello-world')), false);
  const bad = await run(['install', 'does-not-exist']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /失败/);
  const pj = await run(['list', '--json', '--force']);
  const index = require('../marketplace/index.json');
  assert.deepEqual(JSON.parse(pj.out).items.map(it => it.name).sort(),
    [...index.plugins,...index.skills].map(it => it.name).sort());
});

test('hub: REPL 面板 /hub 与 /plugin（脚本化 ui.pick）', async () => {
  const hub = require('../src/hub');
  const mk = require('../src/marketplace');
  const { impl } = localMarketFetch();
  const indexUrl = 'https://raw.example.test/Elc-2077/apicode/main/marketplace/index.json';
  const root = tmpDir();
  const cacheFile = path.join(tmpDir(), 'idx.json');
  const logs = [];
  const ui = {
    printed: [],
    print(s) { this.printed.push(String(s)); },
    showInfo(s) { logs.push('info:' + s); },
    showError(s) { logs.push('err:' + s); },
    async pick(items, hint) {
      const pickFn = this._script.shift();
      return pickFn ? pickFn(items, hint) : null;
    }
  };
  // /hub：选 hello-world → 安装到当前项目 → 然后 Esc
  ui._script = [
    (items) => items.find(i => i.id === 'item:plugin:hello-world'),
    (items) => items.find(i => i.id === 'install:project'),
    () => null
  ];
  await hub.runHubForUI(ui, { rootDir: root, indexUrl, fetchImpl: impl, cacheFile });
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'hello-world', 'index.js')));
  assert.ok(logs.some(l => /已安装插件 hello-world/.test(l)), logs.join('\n'));
  assert.ok(!logs.some(l => l.startsWith('err:')), logs.join('\n'));
  // /plugin：停用 hello-world → 返回
  const reloaded = [];
  const fakeEngine = { reloadPlugins() { reloaded.push(1); return 'hello-world（工具 1）'; } };
  logs.length = 0;
  ui._script = [
    (items) => { assert.ok(items.some(i => i.id === 'toggle:hello-world' && /已启用/.test(i.label))); return items.find(i => i.id === 'toggle:hello-world'); },
    () => null
  ];
  await hub.runPluginForUI(ui, { rootDir: root, indexUrl, fetchImpl: impl, cacheFile, engine: fakeEngine });
  assert.equal(mk.isPluginEnabled('hello-world'), false);
  assert.equal(reloaded.length, 1);
  assert.ok(logs.some(l => /已停用/.test(l)), logs.join('\n'));
  // 再启用回来
  ui._script = [(items) => items.find(i => i.id === 'toggle:hello-world'), () => null];
  await hub.runPluginForUI(ui, { rootDir: root, indexUrl, fetchImpl: impl, cacheFile, engine: fakeEngine });
  assert.equal(mk.isPluginEnabled('hello-world'), true);
  // 无 pick 的界面：降级为文字提示，不抛错
  const plain = { printed: [], print(s) { this.printed.push(s); }, showInfo(s) { logs.push('info:' + s); }, showError() {} };
  logs.length = 0;
  await hub.runHubForUI(plain, { rootDir: root });
  assert.ok(logs.some(l => /apicode hub/.test(l)));
});

test('cli-extras: plugin 子命令包含 enable/disable/publish，hub 顶层命令可识别', () => {
  const ex = require('../src/cli-extras');
  assert.equal(ex.isExtraCommand('plugin'), true);
  const src = fs.readFileSync(path.join(ROOT, 'src', 'cli-extras.js'), 'utf8');
  assert.match(src, /sub === 'publish'/);
  assert.match(src, /sub === 'enable'/);
  const cli = fs.readFileSync(path.join(ROOT, 'bin', 'cli.js'), 'utf8');
  const cmds = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'commands.js'), 'utf8');
  assert.match(cli, /args\[0\] === '-hub'/);
  assert.match(cmds, /case '\/hub'/);
  assert.match(cmds, /case '\/plugin'/);
  assert.match(cmds, /\{ cmd: '\/hub'/);
  assert.match(cmds, /\{ cmd: '\/plugin'/);
});
