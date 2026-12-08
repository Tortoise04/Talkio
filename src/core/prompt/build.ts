/**
 * 组装这一轮发给模型的消息。
 * 原样搬自历史实现，逻辑一字未改，只换了类型来源。
 *
 * 记忆段由 `core/memory/recall.ts` 算好传进来（`input.memory`），这里只负责渲染，
 * 且**段内为空就不输出段标题** —— 空段名会诱导模型照着标题编。
 */

import type { LlmMessage, PromptInput, StoredMsg } from './types.ts';
import { renderMemory } from '../memory/recall.ts';
import { outputRules } from './rules.ts';

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 「他和你是谁」这一段。
 *
 * 规则：
 *   - 说话的是拥有者 → 按 `relationship.kind` 说关系，按 `intimacy` 定能不能撒娇
 *   - 不是拥有者 → 明确"是别人"，避免模型把路人当恋人（旧版这里在反复重复"别叫主人"，
 *     本身就是一种诱导：越强调不要提，越容易提）
 *
 * 全段不出现「主人」二字 —— 关系由配置说，不写死。
 */
function relationshipSegment(input: PromptInput): string[] {
  const { chat, trigger, isOwner, relationship } = input;
  const rel = relationship ?? {
    kind: 'custom' as const,
    myNameForThem: '',
    theirNameForMe: '',
    intimacy: 'mid' as const,
    note: '',
  };
  const inGroup = chat.kind === 'group';

  if (!isOwner) {
    if (trigger.proactive) {
      return [
        inGroup
          ? '这是群聊，你认识的人都还没开口。随口说一句就行，别对着谁撒娇。'
          : '对面不是那个和你最亲近的人，是别人。别撒娇，也别要东西。',
      ];
    }
    return [
      inGroup
        ? '说话的不是和你最亲近的那个人，是群里的别人。你会稍微收着一点。'
        : '说话的不是和你最亲近的那个人，是别人。别撒娇，也别要东西。',
    ];
  }

  // ── 是拥有者 ──
  const baseKind =
    rel.kind === 'custom'
      ? rel.note.trim() || '他是和你关系最近的人'
      : {
          lover: '你们在谈恋爱',
          family: '他是你的家人',
          pet: '他是养你的人，你在他身边长大',
          friend: '你们是朋友',
        }[rel.kind];
  // 称呼 + 自定义补充：这两样是用户写的，永远附在关系句后面
  const call = rel.myNameForThem.trim() ? `你叫他「${rel.myNameForThem.trim()}」` : '';
  const extra = rel.kind === 'custom' ? '' : rel.note.trim();
  const base = [baseKind, call, extra].filter(Boolean).join('。');

  const warmth =
    rel.intimacy === 'low'
      ? '平常心相处，别刻意撒娇。'
      : rel.intimacy === 'mid'
        ? '语气亲近，但别过分黏。'
        : '你可以撒娇、要东西、说点黏人的话。';

  if (trigger.proactive) {
    return [
      inGroup
        ? `他也在群里，只是这会儿没说话。${base}。你可以照样亲近，但别假装他正在跟你聊。`
        : `他这会儿没说话。${base}，${warmth}`,
    ];
  }

  if (inGroup) {
    return [
      `说话的是他。${base}。在群里别太黏，但你会明显更想接他的话。`,
    ];
  }
  return [`说话的是他，${base}。你现在很放松，${warmth}`];
}

function situation(input: PromptInput): string {
  const { now, isNight, chat, trigger } = input;
  const currentText = trigger.text ?? '';
  const lines = [
    `现在是 ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${WEEK[now.getDay()]} ${hhmm(now)}。`,
  ];

  if (chat.kind === 'group') {
    lines.push(`你在群「${trigger.groupName || chat.name}」里，不是一对一，群里还有别人在聊。`);
  } else {
    lines.push(`你在和「${trigger.name}」私聊。`);
  }

  lines.push(...relationshipSegment(input));
  lines.push(
    `当前说话人是${trigger.name}，当前原话是“${currentText}”。`,
    `当前原话里的“我”指${trigger.name}，“你”才指${input.selfName}；历史和其他人的消息只属于各自说话人。`,
  );
  if (/^@[^\s]+\s*$/.test(currentText.trim())) lines.push('纯 @ 只是呼叫，不携带熬夜、睡眠或任何行为事实。');
  if (trigger.atOthers && !trigger.atMe) lines.push('这条消息 @ 的是别人，不是在叫你；@ 后面的名字不是你，别把被 @ 的人的经历当成自己的。');
  if (trigger.correction) lines.push(`本人刚刚纠正：“${trigger.correction}”。撤回此前的错误归因，别继续追问或复述那件事。`);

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
        `【这张已经存好了】库里的标签是「${input.justSavedTag}」。他再提这张图，都是想看/想让你发，不是让你再存一次。`,
        `想发就输出 [表情:${input.justSavedTag}]。这次绝对不要再输出 [存表情]，也别说"存好啦/存起来啦"。`,
      );
    } else if (input.ownerHere) {
      lines.push(
        '（这张图可以用 [存表情] 存进你自己的表情库；想给它定个情绪就写 [存表情:不高兴]。只有他让你存的时候才存，别自作主张。）',
      );
    }
    // 不是拥有者发的图，干脆不提 [存表情] 这回事，免得模型自己想起来去存
  }

  return lines.join('\n');
}

function transcript(history: StoredMsg[], selfName: string, kind: 'private' | 'group' | 'app'): string {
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

  // 长期记忆：段内为空就不输出段标题（renderMemory 负责这件事）
  const memoryBlock = input.memory && input.memory.chars > 0
    ? `${renderMemory(input.memory).join('\n')}\n（这些只是背景资料；旧事实不等于现在的状态，和当前问题无关就别提。）`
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
    memoryBlock,
    relation,
    commitment,
    storyBlock,
    outputRules({
      ownerHere: input.ownerHere,
      story: Boolean(story),
      hasMemory: Boolean(input.memory && input.memory.chars > 0),
    }),
  ]
    .filter(Boolean)
    .join('\n');

  const body = transcript(history, selfName, chat.kind);

  const tail = trigger.proactive
    ? `（没人跟你说话，是你自己想开口。直接输出你要说的那一句。）`
    : chat.kind === 'group'
      ? trigger.structuredText
        ? `${trigger.structuredText}\n\n（轮到你。当前说话人是${trigger.name}，只接当前说话人的消息；他 @ 的别人不是你，他提到的别人也不是你。他的“我”不是你。其他说话人的经历和图片别安到他身上。纯@不含行为事实，本人否认后别再坚持。不想说话就只输出 [SKIP]）`
        : `${trigger.name}：${trigger.text}\n\n（轮到你。当前消息里的“我”指${trigger.name}，“你”才指${input.selfName}${trigger.atOthers ? '；这条 @ 的别人不是你' : ''}。纯@不含行为事实，本人否认后别再坚持。不想说话就只输出 [SKIP]）`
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
