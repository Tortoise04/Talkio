import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, DATA_DIR } from './config.ts';
import { log } from './log.ts';

export type SupervisorInfo = {
  pid: number;
  childPid: number;
  startedAt: number;
  restarts: number;
  lastExit: { code: number | null; at: number; signal?: string } | null;
};

export type ErrorEntry = { at: number; message: string };
export type AlertEntry = { at: number; kind: string; message: string };

const SUPERVISOR_FILE = path.join(ROOT, '.tmp', 'supervisor.json');
const ALERT_FILE = path.join(DATA_DIR, 'alerts.jsonl');

/** 运行状况：给控制台看的那一坨数字 */
export class Health {
  readonly startedAt = Date.now();
  readonly pid = process.pid;
  lastInboundAt = 0;
  lastOutboundAt = 0;
  inbound = 0;
  outbound = 0;
  errors: ErrorEntry[] = [];
  alerts: AlertEntry[] = [];

  markInbound(at = Date.now()): void {
    this.inbound += 1;
    this.lastInboundAt = at;
  }

  markOutbound(at = Date.now()): void {
    this.outbound += 1;
    this.lastOutboundAt = at;
  }

  error(message: string): void {
    this.errors.push({ at: Date.now(), message });
    if (this.errors.length > 30) this.errors.splice(0, this.errors.length - 30);
  }

  /** 需要人知道的事：掉线、崩了、登录过期 */
  alert(kind: string, message: string): void {
    const entry: AlertEntry = { at: Date.now(), kind, message };
    this.alerts.push(entry);
    if (this.alerts.length > 50) this.alerts.splice(0, this.alerts.length - 50);
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.appendFileSync(ALERT_FILE, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      /* 记不下来就算了，不要把主流程带崩 */
    }
    this.error(message);
  }

  snapshot(extra: { wsOnline: boolean; qqOnline: boolean; paused: boolean }): Record<string, unknown> {
    return {
      startedAt: this.startedAt,
      pid: this.pid,
      uptimeMs: Date.now() - this.startedAt,
      lastInboundAt: this.lastInboundAt,
      lastOutboundAt: this.lastOutboundAt,
      inbound: this.inbound,
      outbound: this.outbound,
      errors: this.errors.slice(-12),
      alerts: this.alerts.slice(-12),
      supervisor: readSupervisor(),
      ...extra,
    };
  }
}

export function readSupervisor(): SupervisorInfo | null {
  try {
    return JSON.parse(fs.readFileSync(SUPERVISOR_FILE, 'utf8')) as SupervisorInfo;
  } catch {
    return null;
  }
}

/** Windows 右下角气泡通知。失败就算了，控制台和日志才是主通道。 */
export function notifyToast(title: string, body: string): void {
  if (process.platform !== 'win32') return;
  const escape = (s: string) => s.replace(/'/g, "''");
  // 用托盘气泡而不是 WinRT toast：不用注册 AUMID，在没装商店应用的机器上也能弹
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$n=New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon=[System.Drawing.SystemIcons]::Information',
    '$n.Visible=$true',
    `$n.ShowBalloonTip(8000, '${escape(title)}', '${escape(body)}', [System.Windows.Forms.ToolTipIcon]::Info)`,
    'Start-Sleep -Seconds 9',
    '$n.Dispose()',
  ].join('; ');
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    p.on('error', (err) => log.warn(`气泡通知没发出去：${err.message}`));
    p.unref();
  } catch (err) {
    log.warn(`气泡通知没发出去：${(err as Error).message}`);
  }
}

export function shortTime(at: number): string {
  if (!at) return '还没';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}
