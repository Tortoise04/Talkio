// 守护进程：盯着 src/index.ts，崩了就拉起来，重启次数记在 .tmp/supervisor.json 里给控制台看
// 用法：node scripts/supervisor.mjs
//   --boot   开机自启用，第一次启动前多等几秒（等网络和 QQ 起来）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, '.tmp');
const LOG = path.join(TMP, 'bot.log');
const INFO = path.join(TMP, 'supervisor.json');
const LOCK = path.join(TMP, 'supervisor.pid');
const MAX_LOG = 5 * 1024 * 1024;

fs.mkdirSync(TMP, { recursive: true });

const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const say = (msg) => {
  const line = `${stamp()} · 守护 ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG, line + '\n', 'utf8');
  } catch {
    /* ignore */
  }
};

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 已经在跑就别起第二个
if (fs.existsSync(LOCK)) {
  const old = Number(fs.readFileSync(LOCK, 'utf8').trim());
  if (old && old !== process.pid && alive(old)) {
    console.log(`守护进程已经在跑了（PID ${old}），不用再起一个。`);
    process.exit(0);
  }
}
fs.writeFileSync(LOCK, String(process.pid), 'utf8');

// 日志太大就滚一下
try {
  if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_LOG) {
    fs.renameSync(LOG, LOG + '.1');
  }
} catch {
  /* ignore */
}

const state = {
  pid: process.pid,
  childPid: 0,
  startedAt: Date.now(),
  restarts: 0,
  lastExit: null,
};
const save = () => {
  try {
    fs.writeFileSync(INFO, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
};
save();

let child = null;
let stopping = false;
let crashes = 0;
let lastStartAt = 0;

function start() {
  lastStartAt = Date.now();
  child = spawn(process.execPath, ['src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, TALKIO_SUPERVISED: '1', TALKIO_RESTARTS: String(state.restarts) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  state.childPid = child.pid || 0;
  save();
  say(`已启动小号进程 PID ${state.childPid}`);

  const out = fs.createWriteStream(LOG, { flags: 'a' });
  child.stdout.on('data', (d) => {
    out.write(d);
    process.stdout.write(d);
  });
  child.stderr.on('data', (d) => {
    out.write(d);
    process.stderr.write(d);
  });
  child.on('error', (err) => say(`拉不起来：${err.message}`));
  child.on('exit', onExit);
}

function onExit(code, signal) {
  const uptime = Date.now() - lastStartAt;
  state.lastExit = { code, at: Date.now(), signal: signal || undefined };
  save();

  if (stopping) {
    say('收到停止信号，收工');
    cleanup();
    process.exit(0);
  }

  // 75 = 控制台点的"重启"
  if (code === 75) {
    state.restarts += 1;
    save();
    say('控制台要求重启，1 秒后拉起来');
    setTimeout(start, 1000);
    return;
  }

  // 正常退出（Ctrl+C / 关窗口）：跟着一起停，不要跟你对着干
  if (code === 0) {
    say('小号是正常退出的，守护进程也退出（想让它一直跑就用守护进程启动）');
    cleanup();
    process.exit(0);
  }

  // 崩了
  state.restarts += 1;
  save();
  crashes = uptime > 5 * 60_000 ? 1 : crashes + 1;
  const wait = Math.min(30_000, 1500 * Math.pow(1.8, crashes - 1));
  say(`小号挂了（code=${code ?? signal}），${Math.round(wait / 1000)} 秒后第 ${state.restarts} 次拉起`);
  if (crashes >= 5) say('连着崩了好几次，慢点重试。要是一直这样，跑 npm run check 看看');
  setTimeout(start, wait);
}

function cleanup() {
  try {
    fs.unlinkSync(LOCK);
  } catch {
    /* ignore */
  }
  if (child && child.pid && alive(child.pid)) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    say(`收到 ${sig}，通知小号退出`);
    try {
      child?.kill(sig === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      cleanup();
      process.exit(0);
    }, 3000);
  });
}

process.on('uncaughtException', (err) => say(`守护进程自己出错了：${err.message}`));

const bootDelay = process.argv.includes('--boot') ? 6000 : 0;
say(`守护进程起床（PID ${process.pid}）${bootDelay ? '，等 ' + bootDelay / 1000 + ' 秒让系统起来' : ''}`);
setTimeout(start, bootDelay);
