#!/usr/bin/env node
/**
 * 下载并解压 NapCat（Shell 版），放到 ./napcat。
 *
 *   node scripts/setup-napcat.mjs            # 默认 Shell 版（需要电脑上已装 QQ）
 *   node scripts/setup-napcat.mjs --onekey   # OneKey 版（自带 QQ，体积大但省事）
 *   node scripts/setup-napcat.mjs --force    # 已存在也重下
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEST = path.join(ROOT, 'napcat');
const TMP = path.join(ROOT, '.tmp');
const args = new Set(process.argv.slice(2));
const onekey = args.has('--onekey');
const force = args.has('--force');

const ASSET_NAME = onekey ? 'NapCat.Shell.Windows.OneKey.zip' : 'NapCat.Shell.zip';
const REPO = 'NapNeko/NapCatQQ';

const MIRRORS = [
  (u) => u,
  (u) => `https://ghfast.top/${u}`,
  (u) => `https://gh-proxy.com/${u}`,
  (u) => `https://ghproxy.net/${u}`,
];

function log(msg) {
  console.log(`  ${msg}`);
}

async function resolveAsset() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { 'user-agent': 'talkio-setup' },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const rel = await res.json();
  const asset = rel.assets?.find((a) => a.name === ASSET_NAME);
  if (!asset) {
    throw new Error(`这个 release 里没有 ${ASSET_NAME}，去 ${rel.html_url} 手动下`);
  }
  return { tag: rel.tag_name, url: asset.browser_download_url, size: asset.size };
}

async function download(url, file) {
  for (const [i, wrap] of MIRRORS.entries()) {
    const target = wrap(url);
    process.stdout.write(`\n  下载（线路 ${i + 1}/${MIRRORS.length}）：${new URL(target).host}\n  `);
    try {
      const res = await fetch(target, { redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const total = Number(res.headers.get('content-length') || 0);
      let got = 0;
      let lastTick = 0;
      const out = fs.createWriteStream(file);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
        out.write(Buffer.from(value));
        const now = Date.now();
        if (now - lastTick > 400) {
          lastTick = now;
          const pct = total ? ((got / total) * 100).toFixed(0).padStart(3) : '  ?';
          process.stdout.write(`\r  ${pct}%  ${(got / 1048576).toFixed(1)}MB   `);
        }
      }
      await new Promise((r) => out.end(r));
      if (total && got < total * 0.98) throw new Error(`下载不完整 ${got}/${total}`);
      process.stdout.write('\r  下载完成                    \n');
      return;
    } catch (err) {
      process.stdout.write(`\r  线路 ${i + 1} 失败：${err.message}\n`);
    }
  }
  throw new Error('所有线路都下载失败，请手动从 GitHub Release 下载后解压到 ./napcat');
}

function unzip(file, dest) {
  fs.mkdirSync(dest, { recursive: true });
  try {
    execFileSync('tar', ['-xf', file, '-C', dest], { stdio: 'pipe' });
  } catch (err) {
    throw new Error(`解压失败（${err.message}）。手动解压 ${file} 到 ${dest} 也可以`);
  }
}

async function main() {
  console.log('\n  NapCat 安装');
  console.log('  ─────────────────────────────────────');

  if (fs.existsSync(path.join(DEST, 'launcher.bat')) && !force) {
    log(`已经装好了：${DEST}`);
    log('想重装加 --force');
    return;
  }

  fs.mkdirSync(TMP, { recursive: true });
  const { tag, url, size } = await resolveAsset();
  log(`版本 ${tag} · ${ASSET_NAME} · ${(size / 1048576).toFixed(1)}MB`);

  const zip = path.join(TMP, ASSET_NAME);
  if (!fs.existsSync(zip) || fs.statSync(zip).size < size * 0.98) {
    await download(url, zip);
  } else {
    log('已有下载好的压缩包，跳过下载');
  }

  unzip(zip, DEST);
  log(`已解压到 ${DEST}`);

  const hasLauncher = fs.existsSync(path.join(DEST, 'launcher.bat'));
  console.log('\n  下一步：');
  if (onekey) {
    console.log('   1. 双击 napcat\\launcher.bat（它会自己装一份 QQ，等它跑完）');
  } else {
    console.log('   1. 双击 napcat\\launcher.bat（Win10 用 launcher-win10.bat）');
    console.log('      想直接登录指定号：launcher.bat 123456789');
  }
  console.log('   2. 弹出的控制台里扫码 / 密码登录你的小号');
  console.log('   3. 浏览器打开 http://127.0.0.1:6099 进 WebUI，网络配置里开：');
  console.log('        WebSocket 服务器  端口 3001  token 留空');
  console.log('   4. 回到这个项目 npm start');
  if (!hasLauncher) {
    console.log(`\n  ! ${DEST} 里没找到 launcher.bat，可能压缩包结构不一样，手动看一眼`);
  }
  console.log('');
}

main().catch((err) => {
  console.error(`\n  ✗ ${err.message}\n`);
  process.exit(1);
});
