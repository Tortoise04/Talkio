import fs from 'node:fs';
import path from 'node:path';

export type Range = [number, number];

export type Config = {
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    topP: number;
    maxTokens: number;
    /** 编故事那一轮的输出预算：故事要 150～400 字，还要算上思考 token */
    storyMaxTokens: number;
    /** 额外透传给接口的字段，例如 {"enable_thinking": false} */
    extraBody: Record<string, unknown>;
    /** 看图用的模型。留空 = 不开视觉，图片只当作"没加载出来" */
    vision: {
      baseUrl: string;
      apiKey: string;
      model: string;
    };
  };
  onebot: {
    wsUrl: string;
    token: string;
  };
  console: {
    enabled: boolean;
    port: number;
    /**
     * 谁可以打开控制台。**这是唯一决定监听地址的字段**：
     * - `local`  —— 只绑 127.0.0.1，只有本机能开（默认）
     * - `lan`    —— 绑 0.0.0.0，同一个 WiFi 里的手机/别的电脑能开；**必须设 token**
     * - `tunnel` —— 仍绑 127.0.0.1，外面由 Tailscale / Cloudflare / frp 转发进来；**必须设 token**
     *
     * 留这个口子的原因：以后不管走 VPS 还是内网穿透，都只改这一行，代码不动。
     */
    access: 'local' | 'lan' | 'tunnel';
    /**
     * 运行时由 `access` 算出来，**不要手写**：
     * local/tunnel → 127.0.0.1；lan → 0.0.0.0
     */
    host: string;
    /** 打开控制台要带的密码：http://<ip>:<port>/?t=<token>。`access` 不是 local 时必填 */
    token: string;
    /**
     * 外面的人实际访问用的地址，例如 `http://100.101.102.103:8789`（Tailscale）
     * 或 `https://yu.example.com`（Cloudflare Tunnel）。
     * 留空则自动用本机局域网地址。将来 App、绑定页、二维码都从这里取，不再各写一份。
     */
    publicUrl: string;
  };
  debug: {
    /** 把每次发给模型的 prompt 全文 + 模型 raw 回复追加到 .tmp/prompts.log，排查"不着调"用 */
    logPrompts: boolean;
    /**
     * 只打日志不真发消息。M2 联通期默认 true —— 免得对着真实 QQ 号乱说话。
     * 接上 LLM（M4）之后，只有在联调时才该关掉它。
     */
    dryRun: boolean;
  };
  /**
   * 你和拥有者**是什么关系**。只影响说话语气，不带任何权限。
   * 拥有者是谁由 `behavior.owner` 决定，和这里无关 —— 关系可以随便改，权限不会跟着变。
   */
  relationship: {
    /** lover 恋人 / family 家人 / pet 他养的 / friend 朋友 / custom 自定义（只读 note） */
    kind: 'lover' | 'family' | 'pet' | 'friend' | 'custom';
    /** 你叫他什么（老公 / 爸 / 老板 / 你）。留空就用「他」 */
    myNameForThem: string;
    /** 他叫你什么（宝贝 / 闺女）。留空就用 QQ 昵称 */
    theirNameForMe: string;
    /** 亲密度，决定能不能撒娇：high 随便黏 / mid 亲近但收着 / low 平常心 */
    intimacy: 'high' | 'mid' | 'low';
    /** 一句话补充，直接进 prompt。kind=custom 时只有它生效 */
    note: string;
  };
  allow: {
    /** "all" 或 QQ 号列表 */
    friends: string[] | 'all';
    /** "all" 或 群号列表 */
    groups: string[] | 'all';
  };
  behavior: {
    /** 引用回复：群里被 @ / 被回时，多大比例把那条引用出来再说话 */
    reply: {
      quoteChance: number;
    };
    presence: {
      /** 睡觉时段，本地时间 HH:mm */
      sleepStart: string;
      sleepEnd: string;
      /** 睡觉时段被 @ 时仍然回复的概率 */
      sleepMentionChance: number;
    };
    /** 除了 QQ 昵称，别人叫你这些名字也算在叫你 */
    names: string[];
    /**
     * **拥有者**的 QQ 号，支持多个用逗号分隔（"10001,10002"）。
     *
     * 这是**权限**，不是"你俩什么关系"：
     *   - 拥有者能下指令（存表情 / 提醒 / 看图），能改人格、删记忆、绑账号
     *   - 你俩是恋人、亲人、宠物、朋友 —— 那是 `relationship` 的事
     * 帮你妈部署一只，拥有者是她，关系是 family，两不相干。
     */
    owner: string;
    /**
     * `owner` 里只写 id、不写渠道前缀时，这个 id 属于哪个渠道。
     *
     * 为什么放在配置而不是 core 里：core 不该知道"默认是 QQ" —— 那是部署者
     * 的事。接了第二种渠道之后，把这里改成新渠道，owner 就可以直接写它的 id。
     */
    ownerChannel: string;
    private: {
      replyChance: number;
      maxPerMinute: number;
    };
    group: {
      /** 没有 @ 也没有叫名字时的基础搭话概率 */
      replyChance: number;
      /** 被叫名字时的回复概率 */
      nameMentionChance: number;
      /** 被 @ 时的回复概率 */
      atChance: number;
      /** 自己刚说完话后的静默期（秒） */
      cooldownSeconds: Range;
      /** 每 10 分钟最多主动说话次数 */
      maxPerTenMinutes: number;
    };
    humanize: {
      /** 看到消息后到"开始打字"的延迟 ms */
      readDelay: Range;
      /** 每个字的打字耗时 ms */
      typingPerChar: Range;
      typingMin: number;
      typingMax: number;
      /** 多条气泡之间的间隔 ms */
      betweenBubbles: Range;
      maxBubbles: number;
      /**
       * 句尾补个"啊/吧/了"的概率。**默认 0**：这是人设的口味，
       * 冷淡或书卷气的人设一加就变味，所以谁要谁开。
       */
      casualizeChance: number;
      /** "想一半先发一条"的概率。同样默认 0，改了节奏不改内容 */
      thinkSplitChance: number;
      /** 用表情回应代替说话的概率（仅群聊） */
      reactInsteadChance: number;
      /** 深夜打字变慢的倍数 */
      nightSlowdown: number;
    };
    stickers: {
      /** 关掉就只发文字 */
      enabled: boolean;
      /** 表情包放哪（相对项目根目录） */
      dir: string;
      /** 回完一句之后，顺手补一张表情的概率 */
      chanceAfter: number;
      /** 同一会话里连续两张表情包至少隔多少条文字 */
      minTextBetween: number;
    };
    /**
     * 发语音。刻意做得很克制：只在「深夜 / 哄人 / 睡前」这几种情境才允许，
     * 平时一律打字——语音是调味，不是常态。
     */
    voice: {
      enabled: boolean;
      /** auto = 填了火山就走火山、失败自动退 Edge；也可以强制某一个 */
      provider: 'auto' | 'volc' | 'edge';
      volc: {
        /**
         * 新版控制台的 API Key（一把就够，走 v3 接口，语音合成 2.0）。
         * 格式是一串 UUID，填了它就不用管下面两个。
         */
        apiKey: string;
        /** v3 的资源 ID：2.0 = seed-tts-2.0；1.0 音色才用 seed-tts-1.0 */
        resourceId: string;
        /** 旧版控制台 → 语音合成 → 应用管理里的 APP ID */
        appId: string;
        /** 同一个地方的 Access Token */
        token: string;
        /** 一般就是 volcano_tts */
        cluster: string;
        /** 音色：2.0 用 *_uranus_bigtts，1.0 用 *_moon_bigtts */
        voiceType: string;
        /** 部分音色支持 happy / sad / angry / neutral，留空就不传 */
        emotion: string;
        speedRatio: number;
      };
      edge: {
        voice: string;
        /** 语速，如 "+0%" / "-10%" */
        rate: string;
        pitch: string;
      };
      /** 哪几种情境允许发语音：night 深夜、comfort 对方难受、goodnight 睡前 */
      situations: Array<'night' | 'comfort' | 'goodnight'>;
      /**
       * 拥有者/对方一句话点它发语音（「发条语音」「说给我听」）就直接发，
       * 不看情境、也不吃每日上限。关掉就只认下面那几种情境。
       */
      onRequest: boolean;
      /** 深夜档，本地时间 HH:mm（可以跨零点） */
      nightStart: string;
      nightEnd: string;
      /** 一天最多发几条，防止半夜刷屏 */
      maxPerDay: number;
      /** 超过这个字数就不合成，太长念出来很怪 */
      maxChars: number;
      /** 群里不发语音（默认开，群里发语音最招人烦） */
      privateOnly: boolean;
      /** 只对拥有者发语音：别人私聊它也只打字（默认开） */
      ownerOnly: boolean;
      /** 合成失败时悄悄退回文字，不在日志里刷警告 */
      quietFallback: boolean;
      /**
       * 语气指令（2.0 的「指令遵循」）：照着这段话说，情绪和语速会跟着变。
       * 不念出来、也不计费。留空就用内置默认。
       */
      tones: {
        /** 你让它发语音时用的语气 */
        request: string;
        night: string;
        comfort: string;
        goodnight: string;
      };
      /** 不加情境时的兜底语气，一般留空 */
      tone: string;
      /** 音量微调 [-50,100]，0 是不动；夜里想更轻就填 -10 左右 */
      loudnessRate: number;
    };
    style: {
      /** 命中就重新生成一次 */
      bannedPhrases: string[];
      /** 单条气泡软上限，超过就切 */
      softBubbleChars: number;
      /** 是否把句末句号去掉（QQ 聊天更常见） */
      dropTrailingPeriod: boolean;
    };
    /** 闲着没事主动找你说话 */
    promise: {
      /** 到点没人说话时，是否替它直发原文（关掉就只等有人说话时提） */
      enabled: boolean;
      /** 到点之后再等多久还没说，就直发（分钟） */
      graceMinutes: number;
    };
    proactive: {
      enabled: boolean;
      /** 两次主动搭话之间的随机间隔（分钟） */
      gapMinutes: Range;
      /** 连着追几条没人理就停 */
      maxUnanswered: number;
      /** 群里也主动（默认不开，群里主动最招人烦） */
      groups: boolean;
      /** 免打扰时段，本地时间 HH:mm */
      quietStart: string;
      quietEnd: string;
    };
    /** 被戳一下要不要戳回去 */
    poke: {
      enabled: boolean;
      chance: number;
      maxPerHour: number;
    };
    memory: {
      /** 带去模型的最近消息条数 */
      window: number;
      /** 每多少轮触发一次长期记忆压缩（旧口径，保留兼容） */
      summarizeEvery: number;
      /** 单聊最多保留多少条原始记录（JSONL 只追加，这个只影响读取） */
      maxStoredMessages: number;
      /** 一个人最多记多少条事实 */
      personFactsMax: number;
      /** 多少天没互动就清掉这个人的记忆 */
      retentionDays: number;
      /** 同一个人攒够几次互动，就为他跑一次摘要 */
      interactionRounds: number;
      /** 记忆系统版本：1=旧（会话三档+people），2=新（六类+scene） */
      version: number;
      /** 单轮注入记忆的字符预算 */
      recallBudget: { soft: number; hard: number };
      /** profile 各类型行数配额 */
      profileQuota: { identity: number; relation: number; preference: number };
    };
    /**
     * 「根据群里谁最近的发言编故事」。
     * 被 @ 之后说一句「根据薄荷最近 20 条写个社死篇」就触发，回复发在同一处。
     * 故事本身不写进记忆（不占 400 条缓冲、不进归档）。
     */
    story: {
      /** 关掉就不记归档、也不认编故事的请求（回到今天以前的行为） */
      enabled: boolean;
      /** 没说条数时默认取多少条素材 */
      defaultCount: number;
      /** 一次最多取多少条，防止把上下文撑爆 */
      maxCount: number;
      /** 归档保留几天（只影响清理，不影响读取） */
      archiveDays: number;
    };
  };
};

export const DEFAULTS: Config = {
  llm: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 1.05,
    topP: 0.95,
    // 这是「思考 + 正文」共用的预算：推理模型的思考 token 也算在里面，
    // 留给 260 会经常被思考吃光、正文为空。700 是"够思考 + 短回复"的余量。
    maxTokens: 700,
    // 编故事单独给大一点的预算：故事正文 150～400 字，700 会连思考带正文一起被截断
    storyMaxTokens: 1600,
    extraBody: {},
    vision: { baseUrl: '', apiKey: '', model: '' },
  },
  onebot: {
    wsUrl: 'ws://127.0.0.1:3001',
    token: '',
  },
  console: {
    enabled: true,
    port: 8789,
    access: 'local',
    host: '127.0.0.1',
    token: '',
    publicUrl: '',
  },
  debug: {
    logPrompts: false,
    dryRun: true,
  },
  relationship: {
    kind: 'custom',
    myNameForThem: '',
    theirNameForMe: '',
    intimacy: 'mid',
    note: '',
  },
  allow: {
    friends: 'all',
    groups: 'all',
  },
  behavior: {
    reply: {
      quoteChance: 0.6,
    },
    presence: {
      sleepStart: '01:00',
      sleepEnd: '07:00',
      sleepMentionChance: 0.35,
    },
    names: [],
    owner: '',
    ownerChannel: 'qq',
    private: {
      replyChance: 0.97,
      maxPerMinute: 12,
    },
    group: {
      replyChance: 0.05,
      nameMentionChance: 0.85,
      atChance: 1,
      cooldownSeconds: [90, 240],
      maxPerTenMinutes: 6,
    },
    humanize: {
      readDelay: [250, 1600],
      typingPerChar: [55, 110],
      typingMin: 900,
      typingMax: 6500,
      betweenBubbles: [1500, 3500],
      maxBubbles: 3,
      casualizeChance: 0,
      thinkSplitChance: 0,
      reactInsteadChance: 0.06,
      nightSlowdown: 1.6,
    },
    stickers: {
      enabled: true,
      dir: 'data/stickers',
      chanceAfter: 0.1,
      minTextBetween: 2,
    },
    voice: {
      enabled: true,
      provider: 'auto',
      volc: {
        apiKey: '',
        resourceId: 'seed-tts-2.0',
        appId: '',
        token: '',
        cluster: 'volcano_tts',
        // 2.0 的音色名都以 _uranus 结尾；填了旧版的 APP ID + Token 记得换成 *_moon_bigtts
        voiceType: 'zh_female_vv_uranus_bigtts',
        emotion: '',
        speedRatio: 1,
      },
      edge: {
        voice: 'zh-CN-XiaoxiaoNeural',
        rate: '+0%',
        pitch: '+0Hz',
      },
      situations: ['night', 'comfort', 'goodnight'],
      onRequest: true,
      nightStart: '22:30',
      nightEnd: '03:00',
      maxPerDay: 12,
      maxChars: 80,
      privateOnly: true,
      ownerOnly: true,
      quietFallback: true,
      tones: {
        request: '',
        night: '',
        comfort: '',
        goodnight: '',
      },
      tone: '',
      loudnessRate: 0,
    },
    style: {
      bannedPhrases: [
        '作为一个AI',
        '作为AI',
        '作为一个语言模型',
        '我可以帮你',
        '有什么我可以帮',
        '希望对你有帮助',
        '如果你需要更多',
        '总而言之',
        '总结一下',
        '需要注意的是',
        '首先，',
        '其次，',
        '最后，',
      ],
      softBubbleChars: 42,
      dropTrailingPeriod: true,
    },
    promise: {
      enabled: true,
      graceMinutes: 30,
    },
    proactive: {
      enabled: true,
      gapMinutes: [30, 600],
      maxUnanswered: 4,
      groups: false,
      quietStart: '01:00',
      quietEnd: '07:00',
    },
    poke: {
      enabled: true,
      chance: 0.7,
      maxPerHour: 6,
    },
    memory: {
      window: 30,
      summarizeEvery: 10,
      maxStoredMessages: 400,
      personFactsMax: 40,
      retentionDays: 30,
      interactionRounds: 4,
      version: 2,
      recallBudget: { soft: 700, hard: 1000 },
      profileQuota: { identity: 2, relation: 2, preference: 3 },
    },
    story: {
      enabled: true,
      defaultCount: 20,
      maxCount: 50,
      archiveDays: 7,
    },
  },
};

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DATA_DIR = path.join(ROOT, 'data');
/**
 * 租户层：一份部署 = 一只鱼，但目录永远带租户名（默认 main）。
 * 以后同一台机器想再跑一只，加个目录就行，不用重构路径。
 */
export const TENANT_ID = (process.env.TENANT_ID ?? 'main').trim() || 'main';
export const TENANTS_DIR = path.join(DATA_DIR, 'tenants');
export const TENANT_DIR = path.join(TENANTS_DIR, TENANT_ID);
/** 跨租户共享的东西（身份绑定表） */
export const GLOBAL_DIR = path.join(DATA_DIR, 'global');
/** 会话缓冲（每会话一个 json）。key 里的冒号会被替换成下划线。存项目根的 logs/，方便直接翻 */
export const CONV_DIR = path.join(ROOT, 'logs');
/** L0 原始层：按天追加的 jsonl，只增不删 */
export const ARCHIVE_DIR = path.join(TENANT_DIR, 'archive');
/** 记忆：L1 事实（facts_*.json）+ L2 画像（profile_*.json） */
export const MEM_DIR = path.join(TENANT_DIR, 'memory');
export const CONFIG_PATH = path.join(ROOT, 'config.json');
export const ENV_PATH = path.join(ROOT, '.env');

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    const cur = out[k];
    out[k] = isPlainObject(cur) && isPlainObject(v) ? deepMerge(cur, v) : v;
  }
  return out as T;
}

/** 极简 .env 读取：KEY=VALUE，支持 # 注释与引号 */
export function loadEnv(file = ENV_PATH): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** access → 实际监听地址。host 不让人手写，就是为了一处生效、不出现"改了这个忘了那个" */
export function bindHostFor(access: Config['console']['access']): string {
  return access === 'lan' ? '0.0.0.0' : '127.0.0.1';
}

/** 令牌太短等于没有：局域网里随便一个人试几万次就进来了 */
const MIN_TOKEN_LEN = 16;

/**
 * 把 `console.access` 落到 `host` 上，并在"对外开放了却没收口"时直接炸掉。
 *
 * 为什么在这里炸而不是在 server 启动时：config 是所有入口（bot / scripts / mock）的必经之路，
 * 放在这里意味着没有人能绕过它把控制台敞开。文档会被跳过，默认值不会。
 */
/**
 * `behavior.ownerName` 是 M2 临时加的、方向错了的字段（它假设拥有者一定有唯一称呼，
 * 且把"权限"和"关系"混成一个词）。M4a 起改用 `relationship.myNameForThem`。
 * 老配置里还留着它，这里只提示一次，不报错 —— 免得升级的人起不来。
 */
let warnedOwnerName = false;
function warnLegacyOwnerName(cfg: Config): void {
  if (warnedOwnerName) return;
  const legacy = String((cfg.behavior as unknown as Record<string, unknown>).ownerName ?? '').trim();
  if (!legacy) return;
  warnedOwnerName = true;
  process.stderr.write(
    `[配置] behavior.ownerName（"${legacy}"）已废弃，改用 relationship.myNameForThem。\n` +
      '        两者的区别：owner 是权限（谁能下指令），relationship 是你俩什么关系。\n',
  );
}

export function applyConsoleAccess(cfg: Config): void {
  const access = cfg.console.access;
  if (access !== 'local' && access !== 'lan' && access !== 'tunnel') {
    throw new Error(`console.access 只能是 local / lan / tunnel，现在是 "${String(access)}"`);
  }
  cfg.console.host = bindHostFor(access);
  cfg.console.publicUrl = cfg.console.publicUrl.trim().replace(/\/+$/, '');

  if (access === 'local') return;
  if (cfg.console.token.trim().length >= MIN_TOKEN_LEN) return;

  const where = access === 'lan' ? '同一个 WiFi 里的任何设备' : '外网（通过隧道转发进来的任何人）';
  throw new Error(
    [
      `console.access="${access}" 意味着 ${where} 都能打开这只鱼的控制台，但 console.token 没设（至少 ${MIN_TOKEN_LEN} 位）。`,
      '先生成一个：',
      '    npm run lan        # 它会顺手打印一个现成的 token',
      '然后把结果填进 config.json 的 console.token，或 .env 里的 CONSOLE_TOKEN。',
      '只想本机用的话，把 console.access 改回 "local"。',
    ].join('\n'),
  );
}

export function loadConfig(): Config {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(TENANT_DIR, { recursive: true });
  fs.mkdirSync(GLOBAL_DIR, { recursive: true });
  fs.mkdirSync(CONV_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  fs.mkdirSync(MEM_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, 2), 'utf8');
  }
  let userCfg: unknown = {};
  try {
    userCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    throw new Error(`config.json 不是合法 JSON：${(err as Error).message}`);
  }
  const cfg = deepMerge(DEFAULTS, userCfg);

  // 第一次运行把 .env.example 复制成 .env，省一步
  if (!fs.existsSync(ENV_PATH)) {
    const example = path.join(ROOT, '.env.example');
    if (fs.existsSync(example)) {
      try {
        fs.copyFileSync(example, ENV_PATH);
      } catch {
        /* 没有写权限就算了 */
      }
    }
  }

  const env = { ...loadEnv(), ...process.env } as Record<string, string>;
  const pick = (k: string) => (env[k] ?? '').trim();

  if (pick('LLM_BASE_URL')) cfg.llm.baseUrl = pick('LLM_BASE_URL');
  if (pick('LLM_API_KEY')) cfg.llm.apiKey = pick('LLM_API_KEY');
  if (pick('LLM_MODEL')) cfg.llm.model = pick('LLM_MODEL');
  if (pick('LLM_VISION_MODEL')) cfg.llm.vision.model = pick('LLM_VISION_MODEL');
  if (pick('LLM_VISION_BASE_URL')) cfg.llm.vision.baseUrl = pick('LLM_VISION_BASE_URL');
  if (pick('LLM_VISION_API_KEY')) cfg.llm.vision.apiKey = pick('LLM_VISION_API_KEY');
  if (pick('ONEBOT_WS_URL')) cfg.onebot.wsUrl = pick('ONEBOT_WS_URL');
  if (pick('ONEBOT_TOKEN')) cfg.onebot.token = pick('ONEBOT_TOKEN');
  if (pick('CONSOLE_PORT')) cfg.console.port = Number(pick('CONSOLE_PORT'));
  if (pick('CONSOLE_ACCESS')) cfg.console.access = pick('CONSOLE_ACCESS') as typeof cfg.console.access;
  if (pick('CONSOLE_TOKEN')) cfg.console.token = pick('CONSOLE_TOKEN');
  if (pick('CONSOLE_PUBLIC_URL')) cfg.console.publicUrl = pick('CONSOLE_PUBLIC_URL');
  // 兼容旧的 CONSOLE_HOST：写 0.0.0.0 就等于 access=lan，免得老配置静默失效
  if (pick('CONSOLE_HOST') === '0.0.0.0') cfg.console.access = 'lan';

  applyConsoleAccess(cfg);
  warnLegacyOwnerName(cfg);
  // 语音：填了火山就等于把语音打开了，不用再去改 config.json
  if (pick('VOLC_TTS_API_KEY')) cfg.behavior.voice.volc.apiKey = pick('VOLC_TTS_API_KEY');
  if (pick('VOLC_TTS_RESOURCE')) cfg.behavior.voice.volc.resourceId = pick('VOLC_TTS_RESOURCE');
  if (pick('VOLC_TTS_APPID')) cfg.behavior.voice.volc.appId = pick('VOLC_TTS_APPID');
  if (pick('VOLC_TTS_TOKEN')) cfg.behavior.voice.volc.token = pick('VOLC_TTS_TOKEN');
  if (pick('VOLC_TTS_CLUSTER')) cfg.behavior.voice.volc.cluster = pick('VOLC_TTS_CLUSTER');
  if (pick('VOLC_TTS_VOICE')) cfg.behavior.voice.volc.voiceType = pick('VOLC_TTS_VOICE');
  if (pick('EDGE_TTS_VOICE')) cfg.behavior.voice.edge.voice = pick('EDGE_TTS_VOICE');
  if (
    pick('VOLC_TTS_API_KEY') ||
    (pick('VOLC_TTS_APPID') && pick('VOLC_TTS_TOKEN')) ||
    pick('EDGE_TTS_VOICE') ||
    /^(1|true|yes|on)$/i.test(pick('VOICE_ENABLED'))
  ) {
    cfg.behavior.voice.enabled = true;
  }

  return cfg;
}

export function saveConfig(cfg: Config): void {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}
