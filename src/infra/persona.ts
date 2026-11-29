/**
 * 人格文件：`data/tenants/<id>/persona.md`。
 *
 * 分发形态下的两个要求：
 *   1. 人格是**用户自己的**，所以放在 data/ 下（不进 git），由用户在控制台/App 里改
 *   2. 首次运行从 `personas/example.md` 复制一份能直接跑的样例，而不是报错
 *
 * 模板变量（都只在**你写的** persona 里生效，代码里不再硬编码关系文案）：
 *   - `{{关系}}`      整段"你俩是什么关系"，由 config 的 relationship 生成
 *   - `{{主人}}`      兼容旧文件：渲染成你叫他什么（myNameForThem），留空则「你」
 *   - `{{我的名字}}`  人格自己的名字（trigger 里的 selfName）
 *   - `{{租户}}`      租户 id
 * `<!-- -->` 注释块不发模型（写给自己看的备注放里面）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, TENANT_DIR, TENANT_ID, type Config } from './config.ts';

export const PERSONA_PATH = path.join(TENANT_DIR, 'persona.md');
const EXAMPLE_PATH = path.join(ROOT, 'personas', 'example.md');

const FALLBACK_PERSONA = `# 我是谁

名字：{{我的名字}}

## 你和他的关系

{{关系}}

## 性格

- （在这里写：怎么说话、在意什么、讨厌什么）

## 不会做的事

- （在这里写：不要做什么。这一段最管用）
`;

export function ensurePersona(): string {
  if (fs.existsSync(PERSONA_PATH)) return PERSONA_PATH;
  fs.mkdirSync(path.dirname(PERSONA_PATH), { recursive: true });
  const fromExample = fs.existsSync(EXAMPLE_PATH) ? fs.readFileSync(EXAMPLE_PATH, 'utf8') : FALLBACK_PERSONA;
  fs.writeFileSync(PERSONA_PATH, fromExample, 'utf8');
  return PERSONA_PATH;
}

/**
 * 把 `relationship` 说成人话，给 `{{关系}}` 用。
 *
 * 注意：这里只描述"你俩是什么关系"，**不提权限**。谁能下指令是 owner 的事，
 * 和这段文案无关 —— 女友也能是 owner，路人也能是朋友。
 */
export function relationshipText(rel: Config['relationship']): string {
  const them = rel.myNameForThem.trim();
  const callThem = them ? `你叫他「${them}」` : '';
  const callMe = rel.theirNameForMe.trim() ? `他叫你「${rel.theirNameForMe.trim()}」` : '';
  const address = [callThem, callMe].filter(Boolean).join('，');
  const tail = address ? `（${address}）` : '';

  if (rel.kind === 'custom') {
    return rel.note.trim() || '他是和你关系最近的人。';
  }

  const base = {
    lover: '你们在谈恋爱，是恋人',
    family: '他是你的家人',
    pet: '他是养你的人，你在他身边长大',
    friend: '你们是朋友',
  }[rel.kind];

  const warmth = {
    high: '你可以撒娇、要东西、说点黏人的话。',
    mid: '语气亲近，但别过分黏。',
    low: '平常心相处，不用刻意讨好。',
  }[rel.intimacy];

  return `${base}${tail}。${warmth}${rel.note.trim() ? ` ${rel.note.trim()}` : ''}`;
}

/** 读人设：去注释块 → 替换模板变量 */
export function readPersona(opts: {
  relationship: Config['relationship'];
  selfName?: string;
}): string {
  ensurePersona();
  const rel = opts.relationship;
  const raw = fs.readFileSync(PERSONA_PATH, 'utf8');
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\{\{关系\}\}/g, relationshipText(rel))
    // 兼容旧文件里写死的 `主人：{{主人}}`：不再有"主人"这个概念，但也不能让它露出字面
    .replace(/\{\{主人\}\}/g, rel.myNameForThem.trim() || '你')
    // 旧模板的行首标签「主人：」也换掉 —— 这行是我们发的模板带出来的，不是用户写的
    .replace(/^主人[：:]/gm, '他：')
    .replace(/\{\{我的名字\}\}/g, opts.selfName?.trim() || '我')
    .replace(/\{\{租户\}\}/g, TENANT_ID)
    .trim();
}

export function writePersona(text: string): void {
  fs.mkdirSync(path.dirname(PERSONA_PATH), { recursive: true });
  fs.writeFileSync(PERSONA_PATH, text, 'utf8');
}

export { PERSONA_PATH as PERSONA_FILE };
