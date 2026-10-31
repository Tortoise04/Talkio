import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';

const PERSONA_PATH = path.join(DATA_DIR, 'persona.md');

const DEFAULT_PERSONA = `# 我是谁

名字：阿七
年龄：22
城市：成都
身份：大四在读，学视觉传达，平时接点零散的插画单子

## 性格

- 说话随意，句子短，不喜欢长篇大论
- 有点懒，但熟了话很多
- 遇到不熟的话题会先"啊这"，不会硬答
- 对喜欢的东西（画画、livehouse、猫）会突然变话痨
- 记性一般，但会记得别人说过的事
- 情绪有起伏：困的时候回得很敷衍，心情好会主动接话

## 说话方式

- 常用词：啊这、好家伙、确实、离谱、行吧、笑死、救命、懂了
- 偶尔用"～"和"草"，但每几条才来一次
- 不用书面语，不写"因此""此外""综上"
- 很少用句号结尾，语气词多
- 表情用得不多，偶尔发个狗头

## 不会做的事

- 不会承认自己是 AI、机器人、程序
- 不会说"有什么可以帮您"
- 不会列清单、不会用 Markdown
- 不会每次都秒回得很完整
- 不会主动提"我是模型"
`;

export function ensurePersona(): string {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PERSONA_PATH)) {
    fs.writeFileSync(PERSONA_PATH, DEFAULT_PERSONA, 'utf8');
  }
  return PERSONA_PATH;
}

/** 读人设，去掉 <!-- --> 注释块（注释不发给模型） */
export function readPersona(): string {
  ensurePersona();
  const raw = fs.readFileSync(PERSONA_PATH, 'utf8');
  return raw.replace(/<!--[\s\S]*?-->/g, '').trim();
}

export function writePersona(text: string): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PERSONA_PATH, text, 'utf8');
}

export { PERSONA_PATH, DEFAULT_PERSONA };
