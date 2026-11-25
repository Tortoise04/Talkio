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
     * 监听地址。默认 127.0.0.1（只有本机能开）。
     * 想让局域网里另一台电脑用浏览器看控制台，改成 0.0.0.0 —— 此时必须同时设 token，
     * 否则下面 startConsole 会拒绝并退回 127.0.0.1。
     */
    host: string;
    /** 绑到非本机地址时，打开控制台要带的密码：http://<ip>:<port>/?t=<token> */
    token: string;
  };
  debug: {
    /** 把每次发给模型的 prompt 全文 + 模型 raw 回复追加到 .tmp/prompts.log，排查"不着调"用 */
    logPrompts: boolean;
  };
  allow: {
    /** "all" 或 QQ 号列表 */
    friends: string[] | 'all';
    /** "all" 或 群号列表 */
    groups: string[] | 'all';
  };
  behavior: {
    presence: {
      /** 睡觉时段，本地时间 HH:mm */
      sleepStart: string;
      sleepEnd: string;
      /** 睡觉时段被 @ 时仍然回复的概率 */
      sleepMentionChance: number;
    };
    /** 除了 QQ 昵称，别人叫你这些名字也算在叫你 */
    names: string[];
    /** 主人的 QQ 号。填了之后，这个人说话对"你"来说是不一样的 */
    /** 主人 QQ 号；支持多个，用逗号分隔（如 "10001,10002"） */
    owner: string;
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
      /** 一条消息里"手滑打错字再补一条"的概率 */
      typoChance: number;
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
       * 主人/对方一句话点它发语音（「发条语音」「说给我听」）就直接发，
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
      /** 只对主人发语音：别人私聊它也只打字（默认开） */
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

const DEFAULTS: Config = {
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
    port: 8788,
    host: '127.0.0.1',
    token: '',
  },
  debug: {
    logPrompts: false,
  },
  allow: {
    friends: 'all',
    groups: 'all',
  },
  behavior: {
    presence: {
      sleepStart: '01:00',
      sleepEnd: '07:00',
      sleepMentionChance: 0.35,
    },
    names: ['大肥鱼', '胖鱼', '鱼鱼'],
    owner: '',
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
      typoChance: 0.02,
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
    },
    story: {
      enabled: true,
      defaultCount: 20,
      maxCount: 50,
      archiveDays: 7,
    },
  },
};

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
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

export function loadConfig(): Config {
  fs.mkdirSync(DATA_DIR, { recursive: true });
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
  if (pick('CONSOLE_HOST')) cfg.console.host = pick('CONSOLE_HOST');
  if (pick('CONSOLE_TOKEN')) cfg.console.token = pick('CONSOLE_TOKEN');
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
