import { loadConfig } from './config.ts';
import { log } from './log.ts';
import { OneBotClient } from './onebot/client.ts';
import { isMessageEvent, isNoticeEvent, type OneBotEvent } from './onebot/types.ts';
import { Store } from './store/store.ts';
import { ensurePersona, readPersona } from './store/persona.ts';
import { Runner, type ActivityEvent } from './agent/runner.ts';
import { Reminders } from './agent/reminders.ts';
import { voiceStatus } from './agent/voice.ts';
import { startConsole } from './console/server.ts';
import { Health, notifyToast, shortTime } from './health.ts';

const cfg = loadConfig();
ensurePersona();

const store = new Store(cfg.behavior.memory.maxStoredMessages);
// 长期不互动的人：记忆整份清掉（lastSpokeAt 和 lastUpdated 都过期才算）
try {
  const gone = store.prunePeople(cfg.behavior.memory.retentionDays ?? 30);
  if (gone.length) log.ok(`清理了 ${gone.length} 个长期没互动的人的记忆：${gone.join(', ')}`);
} catch {
  /* 清理失败不影响启动 */
}
const health = new Health();
const activity: ActivityEvent[] = [];
const groupNames = new Map<string, string>();

/** 所有"发生过什么"都从这里进内存缓冲，控制台的动态页读它 */
function recordActivity(ev: ActivityEvent): void {
  activity.push(ev);
  // 群里每分钟几十条「收/跳过」，缓冲太小的话几十秒就被冲掉一片，
  // "我：xxx"这种稀疏事件根本留不住。留 2000 条 ≈ 小半小时。
  if (activity.length > 2000) activity.splice(0, activity.length - 2000);
  if (ev.type === 'outgoing') health.markOutbound(ev.ts);
  else if (ev.type === 'error') health.error(ev.message);
}

let selfId = 0;
let selfName = '';
let qqOnline = true;   // QQ 账号本身在不在线（协议端连上不等于账号在线）

const client = new OneBotClient({
  wsUrl: cfg.onebot.wsUrl,
  token: cfg.onebot.token,
  onEvent: (ev: OneBotEvent) => {
    if (isMessageEvent(ev)) {
      health.markInbound();
      runner.handle(ev);
    } else if (isNoticeEvent(ev)) {
      runner.handleNotice(ev);
    }
  },
  onReady: (info) => {
    selfId = Number(info.user_id) || 0;
    selfName = (info.nickname || '').trim();
    runner.updateSelf(selfId, selfName);
    log.ok(`登录账号：${selfName}（${selfId}）`);
    void refreshGroups();
    void refreshNickname();
  },
});

/**
 * get_login_info 会缓存登录那一刻的昵称，改过 QQ 昵称后它不刷新。
 * 好友列表里"自己"那条才是最新的，拿它覆盖。
 */
async function refreshNickname(): Promise<void> {
  try {
    const list = await client.getFriendList();
    const me = list.find((f) => Number(f.user_id) === selfId);
    const fresh = (me?.remark || me?.nickname || '').trim();
    if (fresh && fresh !== selfName) {
      log.ok(`昵称更新：${selfName} → ${fresh}`);
      selfName = fresh;
      runner.updateSelf(selfId, selfName);
    }
  } catch (err) {
    log.warn(`拿昵称失败：${(err as Error).message}`);
  }
}

const reminders = new Reminders((r) => {
  void runner.sayReminder(r);
});

const runner = new Runner({
  cfg,
  client,
  store,
  selfId,
  selfName,
  groupNames,
  reminders,
  onActivity: recordActivity,
});

async function refreshGroups(): Promise<void> {
  const groups = await client.getGroupList();
  if (!groups.length) return;
  groupNames.clear();
  for (const g of groups) groupNames.set(String(g.group_id), g.group_name);
  log.info(`已加载 ${groups.length} 个群`);
}

function banner(): void {
  const line = '─'.repeat(48);
  console.log(`\n  ${line}`);
  console.log('   Dyu · 一个在 QQ 上像人一样说话的小号');
  console.log(`   ${line}`);
  log.info(`协议端   ${cfg.onebot.wsUrl}`);
  log.info(`模型     ${cfg.llm.model} @ ${cfg.llm.baseUrl}`);
  log.info(`人设     ${readPersona().length} 字`);
  log.info(`主人     ${cfg.behavior.owner || '（没设置，所有人一视同仁）'}`);
  if (cfg.llm.vision.model) log.info(`看图     ${cfg.llm.vision.model} @ ${cfg.llm.vision.baseUrl || cfg.llm.baseUrl}`);
  if (!cfg.llm.apiKey) log.warn('没配 LLM_API_KEY —— 复制 .env.example 为 .env 填上后重启');
  if (cfg.behavior.proactive.enabled) {
    log.info(
      `主动     ${cfg.behavior.proactive.gapMinutes[0]}-${cfg.behavior.proactive.gapMinutes[1]} 分钟一次，` +
        `免打扰 ${cfg.behavior.proactive.quietStart}-${cfg.behavior.proactive.quietEnd}` +
        `${cfg.behavior.proactive.groups ? '，群里也说话' : ''}`,
    );
  }
  log.info(`提醒     ${reminders.list().length} 条在待（/提醒 列表 可看）`);
  if (cfg.behavior.poke.enabled) log.info(`戳一戳   有 ${Math.round(cfg.behavior.poke.chance * 100)}% 概率戳回去`);
  const v = voiceStatus(cfg);
  if (v.ready) {
    const name = { night: '深夜', comfort: '哄人', goodnight: '睡前' } as Record<string, string>;
    const when = cfg.behavior.voice.situations.map((s) => name[s] ?? s).join('/');
    const auto = cfg.behavior.voice.onRequest
      ? when ? `你让它发就发，闲着的时候只在 ${when}` : '你让它发就发'
      : when ? `只在 ${when}` : '只认手动 /语音 命令';
    log.info(`语音     ${v.note}（一天最多 ${cfg.behavior.voice.maxPerDay} 条，${auto}）`);
  } else {
    log.info(`语音     关着（${v.note}）`);
  }
  if (cfg.behavior.presence.sleepStart !== cfg.behavior.presence.sleepEnd) {
    log.info(`作息     ${cfg.behavior.presence.sleepStart} - ${cfg.behavior.presence.sleepEnd} 说人话，其余时间更困`);
  }
  console.log(`  ${line}\n`);
}

banner();

if (cfg.console.enabled) {
  startConsole({
    cfg,
    store,
    client,
    activity,
    emitActivity: recordActivity,
    health,
    supervised: process.env.DYU_SUPERVISED === '1',
    getSelf: () => ({ selfId, selfName, online: client.online && qqOnline }),
    onRestart: () => {
      log.warn('控制台点了重启，交给守护进程拉起');
      setTimeout(() => {
        try {
          store.saveAll();
        } catch (err) {
          log.error('保存失败', err);
        }
        client.close();
        process.exit(75); // 75 = 我想重启，别当成正常退出
      }, 300);
    },
  });
}

client.connect();

// 每 10 分钟刷新一次群名
setInterval(() => {
  if (client.online) void refreshGroups();
}, 10 * 60_000);

// 每分钟问一次 QQ 账号状态：被踢下线 / 掉登录 要能立刻看见
let lastQqOnline: boolean | null = null;
async function healthCheck(): Promise<void> {
  if (!client.online) {
    qqOnline = false;
    return;
  }
  try {
    const st = await client.call<{ online?: boolean; good?: boolean }>('get_status', {}, 8000);
    const ok = st.online !== false;
    qqOnline = ok;
    if (lastQqOnline === true && !ok) {
      log.error('QQ 账号掉线了 —— 重新双击 login-qq.bat 扫码登录（Dyu 不用重启，它会自己连回来）');
      activity.push({ type: 'error', key: '', message: 'QQ 账号掉线，需要重新登录小号' });
      health.alert('offline', 'QQ 账号掉线，需要重新登录小号');
      notifyToast('Dyu · 小号掉线了', '去 NapCat WebUI 重新扫码登录');
      void tellOwner('（我掉线了……得重新登录一下，等我一会儿）');
    } else if (lastQqOnline === false && ok) {
      log.ok('QQ 账号重新上线了');
      notifyToast('Dyu · 小号回来了', 'QQ 账号重新上线，可以正常聊了');
      health.alert('online', 'QQ 账号重新上线');
      void tellOwner('（我回来啦）');
    }
    lastQqOnline = ok;
  } catch {
    /* 单次查询失败不当作掉线 */
  }
}
setInterval(() => void healthCheck(), 60_000);
setInterval(() => void runner.proactiveTick(), 60_000);
setTimeout(() => void runner.proactiveTick(), 8_000);
setTimeout(() => void healthCheck(), 5_000);

/** 有事想告诉主人：能发就发，发不出去就算了（掉线时本来就发不出去） */
async function tellOwner(text: string): Promise<void> {
  const owner = Number(cfg.behavior.owner);
  if (!owner || !client.online) return;
  try {
    await client.sendPrivate(owner, [{ type: 'text', data: { text } }]);
    health.markOutbound();
  } catch (err) {
    log.warn(`想告诉主人「${text}」但没发出去：${(err as Error).message}`);
  }
}

// 如果是守护进程拉起的"重启"（不是第一次开机），跟主人说一声
if (Number(process.env.DYU_RESTARTS || 0) > 0) {
  setTimeout(() => void tellOwner('（我刚刚重启了一下，现在好了）'), 20_000);
}

let stopping = false;
function shutdown(sig: string): void {
  if (stopping) return;
  stopping = true;
  log.warn(`收到 ${sig}，保存数据后退出`);
  try {
    store.saveAll();
  } catch (err) {
    log.error('保存失败', err);
  }
  client.close();
  setTimeout(() => process.exit(0), 250);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => log.error('未捕获异常', err));
process.on('unhandledRejection', (err) => log.error('未处理的 Promise', err));
