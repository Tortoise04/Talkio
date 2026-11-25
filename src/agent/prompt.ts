import type { Chat, StoredMessage } from '../store/store.ts';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type LlmMessage = { role: 'system' | 'user' | 'assistant'; content: string | ContentPart[] };

export type PromptInput = {
  persona: string;
  chat: Chat;
  history: StoredMessage[];
  selfName: string;
  now: Date;
  isNight: boolean;
  /** 说话的人是不是养你的那个人（主人） */
  isOwner?: boolean;
  /**
   * 这一轮（含 900ms 合批里的每一条）有没有主人在说话。
   * 存表情、定闹钟这类会改东西的动作只认它 —— 群里别人喊"存这个"不算数。
   */
  ownerHere?: boolean;
  trigger: {
    name: string;
    userId: number;
    text: string;
    atMe: boolean;
    mentionedName: boolean;
    answeredMe: boolean;
    burst: number;
    groupName?: string;
    /** 这次不是回人，是你自己憋不住想开口 */
    proactive?: boolean;
    /** 距离上一句话过了多少分钟（主动搭话时用） */
    idleMinutes?: number;
    /**
     * 群里短时间好几个人各说各的话时，给每条标上说话人后的结构化文本
     * （形如"A：xxx\nB：yyy（@你）"）。有了它，群聊 tail 就不再用
     * `${name}：${text}` 这种把所有话算到最后一个人头上的写法。
     */
    structuredText?: string;
  };
  /** 表情库里现在能用的情绪词 */
  stickerTags?: string[];  /** 眼前这个人的记忆（按人存，别的事不进这里）：facts=你俩之间发生过的，background=群里的旧资料 */
  personFacts?: { name: string; uin: number; facts: string[]; background?: string[] };
  /** 刚存进库的那张图的标签：存过了就别再存第二遍 */
  justSavedTag?: string | null;
  /** 这次要回的消息里带的图：photos 走视觉描述，stickers 只是情绪，不描述 */
  images?: {
    dataUrls: string[];
    count: number;
    caption?: string | null;
    photos?: number;
    stickers?: number;
  };
  /** 这个情境允许发语音（对方点了语音 / 深夜 / 哄人 / 睡前）。不允许时干脆不提，模型就不会想着发 */
  voiceAllowed?: boolean;
  /** 对方这轮明确要语音：必须真发一条，不是"看心情" */
  voiceMust?: boolean;
  /**
   * 这一轮是「编故事」：素材已经取好并格式化成 `[20:31] 薄荷：xxx`。
   * 故事本身不写进记忆（runner 那边跳过 store.record），这里只负责写进提示词。
   */
  story?: {
    /** 已经格式化好的素材行（旧→新） */
    material: string;
    /** 实际拿到几条 */
    count: number;
    /** 点名的目标人；没点名就用全群素材 */
    targetName?: string;
    /** 对方要了几条：实际不够时告诉模型别硬凑 */
    askedCount: number;
    /** 风格要求，已经是整句话 */
    hint: string;
    /** 风格名（社死篇 / 燃文 / 开放式结局），没指定就没有 */
    styleLabel?: string;
  };
};

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function situation(input: PromptInput): string {
  const { now, isNight, chat, trigger, isOwner } = input;
  const lines = [
    `现在是 ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${WEEK[now.getDay()]} ${hhmm(now)}。`,
  ];

  if (chat.kind === 'group') {
    lines.push(`你在群「${trigger.groupName || chat.name}」里，不是一对一，群里还有别人在聊。`);
  } else {
    lines.push(`你在和「${trigger.name}」私聊。`);
  }

  if (trigger.proactive) {
    lines.push(
      isOwner
        ? '对面是养你的那个人（主人），只不过他这会儿没说话。你可以照样黏，但别假装他在跟你聊。'
        : chat.kind === 'group'
          ? '这是群聊，群里没有你主人。别把谁叫成"主人"，随口说一句就行。'
          : '对面不是你主人，是别人。别叫"主人"，也别撒娇要东西。',
    );
  } else if (isOwner) {
    lines.push(
      chat.kind === 'group'
        ? '说话的是你的主人。在群里也别太黏，但会明显更想接它的话。'
        : '说话的是你的主人，是养你的人。你现在很放松，可以撒娇、要饭、说点黏人的话。',
    );
  } else if (chat.kind === 'group') {
    lines.push('说话的不是你主人，是别人。你会稍微收着一点，别叫"主人"。');
  } else {
    lines.push('说话的不是你主人，是别人。别叫"主人"，也别撒娇要东西。');
  }

  if (isNight) {
    lines.push('现在是深夜，你有点困，回复会更短、更敷衍，可能懒得打字。');
  }

  if (trigger.proactive) {
    const idle = trigger.idleMinutes ?? 0;
    lines.push(
      idle >= 180
        ? `对面已经 ${Math.round(idle / 60)} 个小时没动静了，房间里只有你自己。`
        : `对面已经 ${idle} 分钟没消息了，空气有点安静。`,
      '是你自己先开的口，不是被叫的。别问"在吗""忙不忙""还在吗"这种空话，说点具体的：想起一件事、念叨一句、报告你在干什么、撒个娇要东西。',
      '一句话就够，别连发，别追问到底为什么没回。',
    );
  } else if (trigger.atMe) lines.push('对方刚刚 @ 了你，是在直接找你。');
  else if (trigger.mentionedName) lines.push('对方刚刚提到了你的名字。');
  else if (trigger.answeredMe) lines.push('对方在回你上一句话。');
  else if (chat.kind === 'group') lines.push('群里没人直接叫你，你是看到聊天才想插一句。');

  if (trigger.burst > 1) lines.push(`对方连续发了 ${trigger.burst} 条，可以一起回应，别逐条作答。`);

  if (input.stickerTags?.length) {
    lines.push(`你的表情库里有这些情绪：${input.stickerTags.join('、')}。[表情:情绪] 要用这几个词之一，不然挑不准。`);
  }

  if (input.voiceMust) {
    lines.push(
      '【对方这次是要你出声】他让你发语音，这一轮必须真的发一条语音过去，只打字不算回应。',
      '写法：把要念的那句话前面单独写 [语音]，后面整句就是会被念出来的内容。',
      '那句按平时说话的口气写，8～25 个字，说完整一句；别只蹦两三个字（"下午好"这种，听的人只接得住最后两个字），也别写成书面语。',
      '别带表情、链接、括号旁白（这些会被丢掉）。剩下的内容可以另外用 ||| 分条打字，但至少要有那一条 [语音]。',
    );
  } else if (input.voiceAllowed) {
    lines.push(
      '这个点适合出声说话。想用语音就在那条前面单独写 [语音]，系统会把你后面那句话真的念出来发过去。',
      '只在它真的比打字更合适的时候用（哄人、睡前、懒得多打），一次回复最多一条，别逞能。',
      '念的那句要 8 个字以上、说完整，太短的一句听着像被吞了半句；也别把表情、链接、括号旁白写进去（那部分会被丢掉）。',
    );
  }

  const imgs = input.images;
  if (imgs && imgs.count > 0) {
    const stickers = imgs.stickers ?? 0;
    const photos = imgs.photos ?? (stickers ? 0 : imgs.count);
    const saidText = Boolean(trigger.text && trigger.text !== '[图片]' && trigger.text !== '[表情包]');

    if (photos > 0) {
      if (imgs.caption) {
        lines.push(
          `对方发了 ${photos} 张图，你看清楚了。图里是：${imgs.caption}`,
          '（这是你自己看到的东西，不是对方说的。用你自己的话说，可以挑一两个细节（颜色、东西、表情、图上的字）提一句，但别整段复述，也别像在做图像描述。）',
          '（别再说"看不清""图没加载出来""看不到图"——这次你确实看到了。以前说过这类话不用管，现在能看见。）',
        );
      } else if (imgs.dataUrls.length) {
        lines.push(`对方发了 ${photos} 张图，图附在最后，你直接看图说话，别说什么"收到图片"。`);
      } else {
        lines.push('对方发的是图片，但你这边的图没加载出来，你看不到内容。别猜图里是什么，被问到就说没加载出来。');
      }
    }

    // 表情包 = 语气，不是内容。正常人不会给别人的表情包做解说
    if (stickers > 0 && !saidText) {
      lines.push(
        '对方只甩了个表情包，一个字没写。',
        '别解说这个表情包、别念图上的字、别描述图里画了什么——没人发表情包是为了听你解释它。',
        '你就顺着那股情绪应一声：笑一下、来一句短的、或者干脆也甩一个表情包回去。',
      );
    } else if (stickers > 0) {
      lines.push('（对方后面还跟了个表情包，那只是个语气，别解说它、别提它画了什么，回他的话就行。）');
    }

    if (input.justSavedTag) {
      lines.push(
        `【这张已经存好了】库里的标签是「${input.justSavedTag}」。主人再提这张图，都是想看/想让你发，不是让你再存一次。`,
        `想发就输出 [表情:${input.justSavedTag}]。这次绝对不要再输出 [存表情]，也别说"存好啦/存起来啦"。`,
      );
    } else if (input.ownerHere) {
      lines.push(
        '（这张图可以用 [存表情] 存进你自己的表情库；想给它定个情绪就写 [存表情:不高兴]。只有主人让你存的时候才存，别自作主张。）',
      );
    }
    // 不是主人发的图，干脆不提 [存表情] 这回事，免得模型自己想起来去存
  }

  return lines.join('\n');
}

function outputRules(input: { ownerHere?: boolean; story?: boolean } = {}): string {
  const owner = Boolean(input.ownerHere);
  const story = Boolean(input.story);
  return [
    '【怎么回】',
    ...(story
      ? [
          '- 这一轮是编故事，不是普通聊天：正文 150～400 字，用 ||| 分成 2～3 条发（一条一到两小段）。',
          '- 只能用素材里出现过的人和事，别新增人物、别编出没发生过的关系；笑点/泪点要落在素材里真实出现过的细节上。',
        ]
      : ['- 就像真的在用手机聊天。短句为主，一条 5～25 个字，最多 3 条。']),
    ...(owner
      ? [
          '- 主人@你并明确下指令（存、发、提醒、记闹钟、看图）时，那个指令是第一优先：先把指令做了（输出 [存表情]/[提醒:...] 等），再聊别的。别被同期群里别人的闲聊带跑，别先去回应无关的话题。',
        ]
      : []),
    '- 只回眼前最新这条，尤其是@你或回复你的那句。上面已经聊过、已经给了答复的话题（哪怕你觉得之前没答好），别再翻出来答一遍。群里好几个人同时说话时，看清每条是谁说的再回，别把甲说的话算到乙头上。',
    '- 想分多条发就用 ||| 隔开，比如：啊这|||你认真的？',
    '- 不要用 Markdown、不要列表、不要加粗、不要括号里写旁白。',
    '- 不要总结对方的话，不要复述，不要说"我理解你的意思"。',
    '- 不要每句都追问，也不要每条都接得很满；有时候回一半就够了。',
    '- 不要用"作为AI""作为一个语言模型"这类话，你就是这个人。',
    '- 不要主动说自己是机器人、程序、模型，被问到就按普通人的方式糊弄过去。',
    '- 不要每次都用同样的口癖，别重复上一条说过的句子。',
    '',
    '【什么时候不回】',
    '- 如果这条消息没什么可说的、你插不上话、或者只是别人在刷屏，只输出：[SKIP]',
    '- 如果是群里别人之间的对话，跟你没关系，也输出 [SKIP]。',
    '',
    '别给表情包或图片做说明：不说"这个表情包的意思是…"、不念图上的字、不描述画面。你发的和对方发的都算。',
    ...(owner
      ? [
          '【已经存过的】主人再要那张图时，直接 [表情:标签] 发出去，不重复存、不说"存好啦"。',
          '【存表情】主人让你把刚发的图/表情包存起来当表情时，回复里要带一条 [存表情]（想定情绪就 [存表情:不高兴]）。系统会真的存下来，之后你可以用 [表情:不高兴] 发它。光说"存好啦"不加这个标记等于没存。已经存过的图，主人让你"发出来"时就用 [表情:情绪]，别存第二遍。',
        ]
      : []),
    '【表情包】想发一张表情包，就把 [表情] 单独放一条；想指定情绪写 [表情:开心] / [表情:累] / [表情:馋] / [表情:委屈] / [表情:无语]。这是允许出现的方括号之一，真的会有一张图发出去。情绪明显的时候（笑疯了、累瘫了、馋、撒娇）用一次，别每句都用。',
    '【语音】只有系统明确给了你 [语音] 这个选项（对方要语音，或者这轮它自己判断适合出声）才能用：把 [语音] 单独放在那句最前面，系统会把那句话合成成真的语音发出去。没给这个选项就别写 [语音]，写了也不会发。',
    '',
    ...(owner
      ? [
          '【提醒】主人让你"提醒他某件事"时，先用一句话问清是哪天几点（没说清就问，别自己编时间）；时间明确之后，在回复里带一条 [提醒:2026-10-27 08:00|吃药]，系统会真的到点叫他。时间用 24 小时制。',
          '',
        ]
      : []),
    '【输出】只输出你要发的内容本身，不要解释，不要加引号。',
  ].join('\n');
}

function transcript(history: StoredMessage[], selfName: string, kind: 'private' | 'group'): string {
  void selfName;
  const lines: string[] = [];
  for (const m of history) {
    if (m.role === 'me') {
      // 用「我」而不是自己的昵称：名字里带括号时模型会照着抄成"名字：xxx"
      lines.push(`我：${m.text}`);
    } else if (kind === 'group') {
      lines.push(`${m.name}：${m.text}`);
    } else {
      lines.push(`${m.name}：${m.text}`);
    }
  }
  return lines.join('\n');
}

export function buildMessages(input: PromptInput): LlmMessage[] {
  const { persona, chat, history, selfName, trigger } = input;

  // 按人记的事实：只放"眼下这个人"的，不把别人的事混进来
  const personMemory = input.personFacts?.facts.length
    ? `【你记得${input.personFacts.name || '这个人'}的事】\n${input.personFacts.facts
        .map((f) => `- ${f}`)
        .join('\n')}\n`
    : '';
  // 背景：群里的旧资料（未必跟你俩有关），单独一段，别当成你们之间发生过的事
  const personBackground = input.personFacts?.background?.length
    ? `【关于${input.personFacts.name || '这个人'}的背景资料（群里的旧印象，不一定跟你俩有关，别当成你们之间发生过的事）】\n${input.personFacts.background
        .map((f) => `- ${f}`)
        .join('\n')}\n`
    : '';

  // 关系：只写"熟的人"，陌生人不出现在这里
  const rels = (chat.relations ?? []).filter((r) => r.alias || r.note);
  const relation = rels.length
    ? `【你熟悉的这些人】\n${rels
        .slice(-8)
        .map((r) => `- ${r.name}${r.alias ? `，你叫他/她「${r.alias}」` : ''}${r.note ? `：${r.note}` : ''}`)
        .join('\n')}\n`
    : '';

  // 承诺：只放"我自己答应过"的，避免把别人的话记成我的
  const cmts = (chat.commitments ?? []).slice(-6);
  const commitment = cmts.length
    ? `【你自己答应过、还没确认做到的事】\n${cmts.map((c) => `- ${c.text}`).join('\n')}\n`
    : '';

  // 编故事：素材是现取的聊天记录，跟"你俩之间发生过的事"不是一回事，单独一段
  const story = input.story;
  const storyLines: string[] = [];
  if (story) {
    storyLines.push('【这一轮是编故事】');
    storyLines.push(
      story.targetName
        ? `写谁：${story.targetName}（用这个名字，别改名、别换人）`
        : '写谁：素材里出现的这些人，可以写成群像',
    );
    if (story.styleLabel) storyLines.push(`风格：${story.styleLabel}`);
    storyLines.push(story.hint);
    if (story.count > 0) {
      storyLines.push(
        `素材（聊天记录，从旧到新，共 ${story.count} 条${
          story.count < story.askedCount ? `；这个量已经够了，别硬凑到 ${story.askedCount} 条` : ''
        }）：`,
        story.material,
      );
    } else {
      storyLines.push('素材：没找到能用的聊天记录。就直接跟对方说没找着，绝对不要凭空编。');
    }
    storyLines.push('故事贴着素材写：梗、语气、细节都从上面这些聊天里来，别写成陌生人。');
  }
  const storyBlock = storyLines.length ? `${storyLines.join('\n')}\n` : '';

  const system = [
    persona,
    '',
    '【重要】下面是你正在经历的聊天，你不是在扮演角色，你就是这个人。',
    '',
    '【情境】',
    situation(input),
    personMemory,
    personBackground,
    relation,
    commitment,
    storyBlock,
    outputRules({ ownerHere: input.ownerHere, story: Boolean(story) }),
  ]
    .filter(Boolean)
    .join('\n');

  const body = transcript(history, selfName, chat.kind);

  const tail =
    trigger.proactive
      ? `（没人跟你说话，是你自己想开口。直接输出你要说的那一句。）`
      : chat.kind === 'group'
      ? trigger.structuredText
        ? `${trigger.structuredText}\n\n（轮到你。群里好几个人在说话，看清是谁说的再回，被@或回复你的那条优先接。不想说话就只输出 [SKIP]）`
        : `${trigger.name}：${trigger.text}\n\n（轮到你。不想说话就只输出 [SKIP]）`
      : `${trigger.name}：${trigger.text}\n\n（轮到你回复，直接输出你说的话）`;

  const userText = `${body ? `${body}\n` : ''}${tail}`;
  const imgs = input.images?.dataUrls ?? [];
  const userMsg: LlmMessage = imgs.length
    ? {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          ...imgs.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
        ],
      }
    : { role: 'user', content: userText };

  return [{ role: 'system', content: system }, userMsg];
}

export function buildSummaryPrompt(
  history: StoredMessage[],
  existing: string[],
  /** 这段会话里说话够多的人（只有他们才允许被记成"关系"） */
  speakers: { userId: number; name: string; count: number }[] = [],
  existingRelations: { userId: number; name: string; alias?: string; note?: string }[] = [],
  existingCommitments: string[] = [],
  /** 鱼鱼的 QQ 号：用来认「这句话是不是在跟鱼说」 */
  selfUin?: number,
): LlmMessage[] {
  const lines = history
    .map((m) => {
      const who = m.role === 'me' ? '我' : m.name;
      const toMe = selfUin && m.role !== 'me' && m.text.includes(`@${selfUin}`) ? '（对鱼说）' : '';
      return `${who}${toMe}：${m.text}`;
    })
    .join('\n');
  return [
    {
      role: 'system',
      content: [
        '你在帮一个叫「鱼鱼」（也叫鱼）的人维护聊天记忆，鱼鱼是群里的 AI 小号。从下面的对话里提取「值得长期记住」的信息。',
        '只记跟鱼鱼有关的内容：别人对鱼鱼说了什么、做了什么、送了什么；鱼鱼自己说过什么、答应过什么；对方和鱼鱼是什么关系、怎么称呼鱼鱼。',
        '行首标了「（对鱼说）」的，就是直接在对鱼鱼说话。',
        '跟鱼鱼无关的闲聊（群友之间聊配队、抽卡、装备、别人的八卦、别人的私人情况），即使信息很具体，也不要记——不要把它写成群友档案。',
        '对方的身份/近况，只有和鱼鱼有关联时才顺手记（「他答应请鱼吃大白饭」可以记，「他玩星铁欢愉队」不记）。',
        '不要记鱼鱼的人设和设定（鱼鱼是谁、怎么说话在人设文件里），但可以记鱼鱼做过什么、说过什么、答应过什么。',
        '不要把别人对鱼鱼的调侃、贴的标签（"你很呆""小果蝇"）当成鱼鱼的事实，除非它本身就是关系的一部分（谁爱这么叫他）。',
        '不要编造。如果这段对话里没有跟鱼鱼相关、值得长期记住的内容，三个数组都给空。',
        '',
        '除了 facts，再判断两件事：',
        '1) relations —— 只针对下面「常说话的人」名单里的人。记「这个人和鱼鱼是什么关系、怎么称呼鱼鱼、和鱼鱼有什么互动」，',
        '   比如 {"userId":123,"name":"小明","alias":"阿明","note":"常逗鱼，给鱼发过红包"}。',
        '   alias 只在对方明确表示过希望怎么被叫时才填；note 不超过 25 字；名单外的人不要写。',
        '2) commitments —— 只记「鱼鱼自己说出口、答应对方要做的事」，比如「帮他看简历」「晚上提醒杯导领奖励」。',
        '   别人的承诺、客套话（"有空聊"）都不算。每条不超过 30 字，最多 3 条。',
        '',
        '输出 JSON：{"facts":["..."],"relations":[{"userId":0,"name":"","alias":"","note":""}],"commitments":[{"text":""}]}',
        'facts 每条不超过 40 字，最多 8 条，每条都要看得出和鱼鱼的关系。没有就输出空数组。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `已有记忆：\n${existing.length ? existing.map((f) => `- ${f}`).join('\n') : '（无）'}`,
        `已有关系：\n${
          existingRelations.length
            ? existingRelations.map((r) => `- ${r.name}(${r.userId})${r.alias ? ` 叫「${r.alias}」` : ''}${r.note ? `：${r.note}` : ''}`).join('\n')
            : '（无）'
        }`,
        `已有承诺：\n${existingCommitments.length ? existingCommitments.map((c) => `- ${c}`).join('\n') : '（无）'}`,
        `常说话的人（只有这些可以记为关系）：\n${
          speakers.length ? speakers.map((s) => `- ${s.name}(${s.userId}) ${s.count} 条`).join('\n') : '（无）'
        }`,
        `最近对话：\n${lines}`,
      ].join('\n\n'),
    },
  ];
}

/**
 * 只针对「一个人」的摘要：只看他和鱼之间这一段，别的人说的一概不进。
 * 返回 {"facts":[...],"alias":"","note":"","commitments":["..."]}。
 */
export function buildPersonSummaryPrompt(
  person: { uin: number; name: string },
  /** 这一段里除了他和鱼，还带着别人的话（用来看他接的是谁的话，不算互动） */
  lines: { who: '我' | '他' | '别人'; text: string; name?: string }[],
  existing: string[] = [],
  selfUin?: number,
): LlmMessage[] {
  const body = lines
    .map((l) =>
      l.who === '我'
        ? `鱼鱼：${l.text}`
        : l.who === '他'
          ? `${person.name}：${l.text}`
          : `${l.name || '别人'}（第三个人）：${l.text}`,
    )
    .join('\n');
  return [
    {
      role: 'system',
      content: [
        `你在帮「鱼鱼」（一个 QQ 小号，${selfUin ?? ''}）记一个人：${person.name}（QQ ${person.uin}）。`,
        '材料里标「（第三个人）」的是别的群友说的话，只用来看他接的是谁的话，别把别人的话算成他说的、也别算成鱼鱼和他的互动。',
        '他接话的对象要看前后顺序：他回的是第三个人，就不能写成他对鱼鱼说。',
        '可以记：他请鱼鱼吃过什么、答应过鱼鱼什么、怎么称呼鱼鱼、和鱼鱼开过什么玩笑、鱼鱼怎么回他的、他送过鱼鱼什么。',
        '不要记：他跟鱼鱼无关的游戏/抽卡/装备话题、他对别人的评价、他的私人情况（除非这件事就是他跟鱼鱼之间的互动）。',
        '不要记「他否认/纠正鱼鱼的猜测」这类内容，也不要记「某某是谁」的身份问答——那只是鱼鱼的认知，不是他的事实。',
        '每条事实必须是他真的做过、说过的事；鱼鱼说的话只当互动背景，不能改写成关于他的事实。',
        '不要记鱼鱼的人设，也不要编造。宁可少记，也不要凑数。',
        '如果这段里没有值得长期记住的，facts 输出空数组。',
        '',
        '输出 JSON：{"facts":["..."],"alias":"","note":"","commitments":["..."]}',
        `facts 每条不超过 40 字、最多 5 条，主语必须是「${person.name}」或「他/她」，要能看出和鱼鱼的关系。`,
        'alias：他明确要求过的称呼，没有就空字符串；note：一句话关系（≤25 字），没有就空；',
        'commitments：只记鱼鱼答应过他、还没做到的事，每条 ≤30 字，最多 2 条。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `已经记住的（别重复）：\n${existing.length ? existing.map((f) => `- ${f}`).join('\n') : '（无）'}`,
        `这段对话：\n${body}`,
      ].join('\n\n'),
    },
  ];
}
