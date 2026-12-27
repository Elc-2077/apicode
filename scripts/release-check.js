// npm run release:check [-- --online]  Never publishes or alters the checkout.
const fs = require('node:fs');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const git = (...args) => cp.execFileSync('git', args, { encoding: 'utf8' }).trim();
const npm = (...args) => JSON.parse(cp.execFileSync(process.execPath,
  [process.env.npm_execpath, ...args, '--ignore-scripts', '--json'], { encoding: 'utf8' }));
const sha = b => 'sha512-' + crypto.createHash('sha512').update(b).digest('base64');

async function check() {
  assert.equal(pkg.version, lock.version);
  const { CHANGELOG, entryFor } = require('../src/whats-new');
  const latestNotes = CHANGELOG[0];
  assert.equal(latestNotes.version, pkg.version, 'Missing current version at the top of src/whats-new.js');
  assert(latestNotes.title?.trim() && latestNotes.items?.length &&
    latestNotes.items.every(item => item.tag?.trim() && item.text?.trim()), 'Empty release notes for ' + pkg.version);
  assert.equal(CHANGELOG.filter(e => e.version === pkg.version).length, 1, 'Duplicate release notes for ' + pkg.version);
  for (const version of latestNotes.recap || []) assert(entryFor(version), 'Missing recap for ' + version);
  for (const doc of ['docs/changelog.md', 'docs/changelog.en.md']) {
    const heading = fs.readFileSync(doc, 'utf8').match(/^## v(\S+)/m);
    assert.equal(heading?.[1], pkg.version, 'Missing current version in ' + doc);
  }
  assert.equal(pkg.version, require('../extensions/vscode/package.json').version);
  assert.ok(pkg.dependencies.typescript && !lock.packages['node_modules/typescript'].dev,
    'Code indexing requires TypeScript in production');
  assert.equal(pkg.version, lock.packages[''].version);
  for (const name of ['README.md', 'README.en.md', 'AGENTS.md'])
    assert(fs.readFileSync(name, 'utf8').split('\n').slice(0, 4).join('').includes(pkg.version), name);
  const [pack] = npm('pack', '--dry-run', '--offline');
  const files = new Set(pack.files.map(f => f.path));
  const listed = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  for (const file of listed) {
    if (!fs.existsSync(file)) continue;
    if (/^(src|bin|marketplace)\//.test(file)) assert(files.has(file), 'Missing from npm package: ' + file);
    if (/\.(?:js|json|ts|md|yml)$|^\.npmignore$/.test(file))
      assert(!fs.readFileSync(file).includes(13), 'Use LF: ' + file);
  }
  const roots = new Set([...pkg.files, 'package.json']);
  assert(files.has('scripts/validate-marketplace.js'));
  for (const f of files) assert(roots.has(f) || roots.has(f.split('/')[0]), 'Unexpected package file: ' + f);
  console.log(pkg.name, pack.version, files.size, 'files', pack.integrity);
  if (!process.argv.includes('--online')) return;
  assert.equal(git('status', '--porcelain'), '', 'Commit changes before comparing a published release');
  const head = git('rev-parse', 'HEAD');
  const remote = git('ls-remote', '--exit-code', 'https://github.com/Elc-2077/apicode.git', 'refs/heads/main').split(/\s/)[0];
  assert.equal(head, remote, 'GitHub main differs from local HEAD');
  const latest = npm('view', pkg.name + '@latest', '--registry=https://registry.npmjs.org', '--prefer-online');
  assert.equal(latest.version, pkg.version);
  assert.equal(latest.dist.integrity, pack.integrity, 'Packed bytes differ from npm latest');
  const url = new URL(latest.dist.tarball);
  assert.equal(url.origin, 'https://registry.npmjs.org');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  assert(response.ok, 'npm download failed');
  assert.equal(sha(Buffer.from(await response.arrayBuffer())), pack.integrity);
  console.log('GitHub main and npm latest verified', head);
}
check().catch(err => { console.error(err.message); process.exitCode = 1; });
