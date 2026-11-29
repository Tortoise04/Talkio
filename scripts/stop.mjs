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

const DRY_EARLY = process.argv.includes('--dry-run');
const stop = (pid, label) => {
  if (!pid) return false;
  if (DRY_EARLY) {
    console.log(`  [dry-run] 会结束${label} PID ${pid}`);
    return true;
  }
  return kill(pid, label);
};

let hit = false;
if (info) {
  hit = stop(info.childPid, '小号') || hit;
  hit = stop(info.pid, '守护进程') || hit;
}

// 兜底：按命令行找，防止 PID 文件过期
// 2026-11-06 修正：只认 Talkio 自己的守护进程与其直接子进程。原来按 'src/index.ts' 全机扫，
// 而 Syu 守卫的命令行同样是 `node src/index.ts`（src/console/procs.ts:232），被连坐 taskkill /F 打死
// （11-06 13:48:33、13:54:30 两次，Syu 的 bot.log 都断在同一秒）。Syu 控制台因为跑的是
// src\console\server.ts 才幸存。同类教训见 kill-dyu-qq.ps1:6（按映像名杀 QQ 会打死 Syu 的 QQ）。
const DRY = DRY_EARLY;
const SUPERVISOR = /supervisor\.mjs/i;
const FOREIGN = /Syu|console[\\/]server\.ts/i;
const OUR_BOT = /src[\\/]index\.ts/i;

function strayNodes() {
  const ps = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const text = ps.trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const cmdOf = new Map(rows.map((r) => [r.ProcessId, String(r.CommandLine || '')]));
  const out = [];
  for (const r of rows) {
    if (r.ProcessId === process.pid) continue;
    const cmd = String(r.CommandLine || '');
    const parentCmd = cmdOf.get(r.ParentProcessId) || '';
    const belongs = SUPERVISOR.test(cmd) || SUPERVISOR.test(parentCmd);
    const foreign = FOREIGN.test(cmd) || FOREIGN.test(parentCmd);
    if (belongs && !foreign) out.push({ pid: r.ProcessId, cmd });
    else if (OUR_BOT.test(cmd) && !SUPERVISOR.test(cmd)) {
      console.log(`  跳过 PID ${r.ProcessId}（不是 Talkio 的进程，不动）：${cmd}`);
    }
  }
  return out;
}

try {
  for (const { pid, cmd } of strayNodes()) {
    if (DRY) {
      console.log(`  [dry-run] 会结束 PID ${pid}：${cmd}`);
      hit = true;
    } else {
      hit = stop(pid, '残留进程') || hit;
    }
  }
} catch (err) {
  console.log(`  兜底扫描失败：${err instanceof Error ? err.message : String(err)}`);
}

try {
  fs.unlinkSync(path.join(ROOT, '.tmp', 'supervisor.pid'));
} catch {
  /* ignore */
}

if (DRY) console.log('（dry-run，没有真的结束任何进程）');
else console.log(hit ? '小号已停止。' : '没找到在跑的小号。');
