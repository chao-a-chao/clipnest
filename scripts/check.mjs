#!/usr/bin/env node
/* ClipNest 静态检查：版本一致性、页面引用的本地资源是否存在、关键资源是否齐全。
 * 用法：node scripts/check.mjs */
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const ok = (msg) => console.log(`  ok  ${msg}`);
const fail = (msg) => { problems.push(msg); console.log(`  FAIL ${msg}`); };

async function exists(rel) {
  try { await access(path.join(root, rel)); return true; } catch { return false; }
}

async function main() {
  console.log('ClipNest checks');

  // 1. JSON files parse
  for (const file of ['version.json', 'manifest.webmanifest', 'fill-recipe.schema.json', 'fill-recipes.example.json']) {
    try {
      JSON.parse(await readFile(path.join(root, file), 'utf8'));
      ok(`${file} is valid JSON`);
    } catch (error) { fail(`${file}: ${error.message}`); }
  }

  // 2. version consistency
  const versionData = JSON.parse(await readFile(path.join(root, 'version.json'), 'utf8'));
  const version = versionData.version;
  const config = await readFile(path.join(root, 'config.js'), 'utf8');
  const cfgVersion = (config.match(/version:\s*['"]([^'"]+)['"]/) || [])[1];
  if (cfgVersion === version) ok(`config.js version matches version.json (${version})`);
  else fail(`config.js version (${cfgVersion}) !== version.json (${version})`);

  // 与构建和下载使用的全名一致，防止含相同版本号的旧架构文件通过校验。
  const expected = {
    dmg: `ClipNest-${version}.dmg`, macos: `ClipNest-${version}-macos.zip`,
    windows: `ClipNest-${version}-windows-x64-setup.exe`,
    web: `ClipNest-web-${version}.zip`, icon: `ClipNest-${version}.icns`
  };
  for (const [key,name] of Object.entries(expected)) {
    if (versionData.assets?.[key] !== name) fail(`version.json assets.${key} must be ${name}`);
  }
  // 只核对应用自己的包段，锁文件里可能有同版本号的无关依赖。
  const cargo = await readFile(path.join(root,'src-tauri/Cargo.toml'),'utf8');
  const lock = await readFile(path.join(root,'src-tauri/Cargo.lock'),'utf8');
  const tauri = JSON.parse(await readFile(path.join(root,'src-tauri/tauri.conf.json'),'utf8'));
  const pkg = cargo.split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0];
  const locked = lock.split(/^\[\[package\]\]\s*$/m).find(block => /^name = "clipnest"\s*$/m.test(block));
  for (const [file,block] of [['Cargo.toml',pkg],['Cargo.lock',locked]]) {
    if (block?.match(/^version\s*=\s*"([^"]+)"/m)?.[1] !== version) fail(`${file} clipnest version must be ${version}`);
  }
  if (tauri.version !== '../version.json') fail('tauri.conf.json must use ../version.json');

  for (const page of ['index.html', 'home.html']) {
    const html = await readFile(path.join(root, page), 'utf8');
    const fallback = (html.match(/0\.\d+\.\d+/) || [])[0];
    if (!html.includes(`v${version}`)) fail(`${page} does not mention v${version}`);
    else ok(`${page} mentions v${version}`);
  }

  // 3. local href/src references exist
  for (const page of ['index.html', 'home.html', 'design-spec.html']) {
    const html = await readFile(path.join(root, page), 'utf8');
    const refs = new Set();
    for (const m of html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)) {
      const ref = m[1];
      if (/^(https?:|mailto:|data:|javascript:)/.test(ref)) continue;
      refs.add(ref.split('?')[0].split('#')[0]);
    }
    let missing = 0;
    for (const ref of refs) {
      if (!(await exists(ref))) { fail(`${page} → missing ${ref}`); missing += 1; }
    }
    if (!missing) ok(`${page}: ${refs.size} local references resolved`);
  }

  // 4. required release assets
  const required = [
    'assets/icon.svg', 'assets/icon.icns', 'assets/icon-1024.png', 'assets/icon-512.png',
    'assets/icon-256.png', 'assets/icon-192.png', 'assets/icon-maskable-512.png',
    'assets/apple-touch-icon.png', 'assets/favicon-32.png', 'assets/donate-wechat.jpg',
    'config.js', 'release.js', 'tools.js', 'version.json', 'manifest.webmanifest',
    'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/build.rs', 'src-tauri/tauri.conf.json',
    'src-tauri/src/main.rs', 'src-tauri/src/clipboard.rs', 'src-tauri/src/history.rs',
    'src-tauri/src/pasteboard.rs', 'src-tauri/src/macos.rs', 'src-tauri/src/tools.rs',
    'src-tauri/src/resident.rs', 'src-tauri/src/tray.rs', 'src-tauri/src/panel.rs',
    'src-tauri/src/macos_files.rs', 'src-tauri/src/history_tests.rs', 'scripts/clipboard.test.mjs',
    'src-tauri/icons/256x256.png', 'macos/Info.plist', 'macos/scripts/build-macos.sh',
    '.github/workflows/ci.yml', '.github/workflows/pages.yml', '.github/workflows/release.yml',
    'ui.js', 'clipboard.js', 'desktop/desktop.mjs', 'desktop/registry.mjs', 'desktop/monitor.js', 'desktop/popup.js', 'desktop/notes.js',
    'desktop/index.html', 'desktop/desktop.css', 'src-tauri/src/monitor.rs', 'src-tauri/src/shortcut.rs', 'src-tauri/src/notes.rs',
    'desktop/shot-geom.mjs', 'desktop/shot.css', 'desktop/capture.html', 'desktop/capture.js', 'desktop/pin.html', 'desktop/pin.js',
    'src-tauri/src/shot.rs', 'scripts/shot.test.mjs', 'scripts/shot-ui.mjs',
    'src-tauri/src/windows.rs', 'src-tauri/src/windows_tray.rs', 'src-tauri/src/windows_files.rs',
    'src-tauri/tauri.windows.conf.json', 'src-tauri/icons/icon.ico', 'src-tauri/installer-hooks.nsh',
    '.github/workflows/windows.yml', 'scripts/verify-windows.ps1', 'scripts/measure-windows.ps1', 'scripts/verify-windows-binary.mjs', 'scripts/desktop.test.mjs', 'scripts/desktop-ui.mjs', 'scripts/build-windows.mjs', 'scripts/build.mjs',
    'scripts/release.test.mjs', 'scripts/windows-acceptance.ps1', 'scripts/test-windows-acceptance.ps1',
    'docs/windows-gui-acceptance.md', 'scripts/soak-macos.py', 'scripts/soak-report.mjs', 'scripts/soak-report.test.mjs',
    'docs/pre-release-checks.md', 'scripts/macos-gui.py', 'scripts/macos-verification-test.py',
    'src-tauri/src/polling.rs', 'src-tauri/src/diagnostics.rs',
    'docs/user-guide.md', 'docs/developer-guide.md', 'docs/repo-metadata.md',
    'docs/ai-gateway.md', 'desktop/gateway.js',
    'src-tauri/src/gateway/mod.rs', 'src-tauri/src/gateway/config.rs', 'src-tauri/src/gateway/http.rs',
    'src-tauri/src/gateway/processor.rs', 'src-tauri/src/gateway/router.rs', 'src-tauri/src/gateway/sse.rs',
    'src-tauri/src/gateway/failover.rs', 'src-tauri/src/gateway/upstream.rs', 'src-tauri/src/gateway/db.rs',
    'src-tauri/src/gateway/tester.rs', 'src-tauri/src/gateway/host.rs', 'src-tauri/src/gateway/tests.rs',
    'scripts/resident-macos.py', 'scripts/resident-report.py'
  ];
  let missingAssets = 0;
  for (const file of required) {
    if (!(await exists(file))) { fail(`required file missing: ${file}`); missingAssets += 1; }
  }
  if (!missingAssets) ok(`required files present (${required.length})`);

  if (problems.length) {
    console.error(`\n${problems.length} problem(s) found`);
    process.exit(1);
  }
  console.log('\nall checks passed');
}

main().catch((error) => { console.error(error); process.exit(1); });
