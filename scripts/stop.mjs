// 停掉守护进程和小号
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const INFO = path.join(ROOT, '.tmp', 'supervisor.json');

function kill(pid, label) {
  if (!pid) return false;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    console.log(`  已结束${label} PID ${pid}`);
    return true;
  } catch {
    return false;
  }
}

let info = null;
try {
  info = JSON.parse(fs.readFileSync(INFO, 'utf8'));
} catch {
  /* 没有就是没在跑 */
}

let hit = false;
if (info) {
  hit = kill(info.childPid, '小号') || hit;
  hit = kill(info.pid, '守护进程') || hit;
}

// 兜底：按命令行找，防止 PID 文件过期
try {
  const ps = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'src/index.ts|supervisor.mjs|supervisor\\.mjs' } | ForEach-Object { $_.ProcessId }",
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  for (const line of ps.split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (pid && pid !== process.pid) hit = kill(pid, '残留进程') || hit;
  }
} catch {
  /* ignore */
}

try {
  fs.unlinkSync(path.join(ROOT, '.tmp', 'supervisor.pid'));
} catch {
  /* ignore */
}

console.log(hit ? '小号已停止。' : '没找到在跑的小号。');
