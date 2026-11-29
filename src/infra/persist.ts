/**
 * 落盘：core 不许 import node:fs，所以凡是 core 要存的东西都从这里过。
 *
 * 写文件用「临时文件 + rename」，避免进程被杀时留下半截 JSON
 * —— 记忆文件被截断就整份读不回来了。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { KeyValueStore } from '../core/ports.ts';

export class JsonStore implements KeyValueStore {
  #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  #path(name: string): string {
    return path.join(this.#dir, `${name}.json`);
  }

  read<T>(name: string): T | null {
    const file = this.#path(name);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    } catch {
      return null;
    }
  }

  /** 列目录里已存的键（去掉 .json）。core 靠它找回"谁有记忆"，不依赖内存缓存 */
  names(): string[] {
    try {
      return fs
        .readdirSync(this.#dir)
        .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
        .map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }

  write<T>(name: string, value: T): void {
    const file = this.#path(name);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }
}
