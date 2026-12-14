/**
 * アクセント辞書（データディレクトリの accents.json、権限 0600）。語ごとに読み（かな）・アクセント型と、エンジン別の細かい設定を持つ。
 * 合成への適用は synthesize.ts（applyAccents。文に含まれる語を選ぶ）と各エンジンの withAccents（zen-tts は engines/zen-tts/accents.ts）。
 *
 * - 1 件は共通の surface・reading・accent・note と、zen-tts だけが意味を持つ zenTts（phrase・strength・contour・pitch・length）
 * - 同じ語の判定は読み辞書と同じ（NFKC + 大文字小文字を同一視）。保存する surface は NFKC で正規化した形
 * - 変更はファイルに原子的に書く（.tmp → rename）。set は 1 件まるごと置き換える
 * - ファイルが壊れていたら起動は止めず空で始める。元のファイルは .broken に退避する（api-tokens.json と同じ）
 */
import { createHash } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { checkDictEntry, type AccentDictEntry } from '../engines/zen-tts/engine.ts';
import { invalid } from '../errors.ts';
import { log } from '../log.ts';
import { writeAtomic } from '../settings.ts';
import { charCount, checkInt, checkKeys, checkObject, checkString, checkSurface } from '../validate.ts';
import { checkNote } from './history.ts';
import { surfaceKey } from './readings.ts';

/** 語数の上限（既存の語の更新は上限でも通る） */
export const MAX_ACCENTS = 500;
/** 読みの上限（コードポイント数） */
export const MAX_ACCENT_READING_CHARS = 100;
/** zenTts に入れられる項目（範囲の検査は zen-tts エンジンの checkDictEntry） */
export const ZEN_TTS_ACCENT_KEYS = ['phrase', 'strength', 'contour', 'pitch', 'length'] as const;
const ENTRY_KEYS = ['surface', 'reading', 'accent', 'note', 'zenTts'] as const;

export type ZenTtsAccent = Pick<AccentDictEntry, (typeof ZEN_TTS_ACCENT_KEYS)[number]>;
export type AccentEntry = {
  surface: string;
  reading: string;
  /** 何拍目の後で下がるか（0 = 平板、1 = 頭高）。無ければモデル任せ */
  accent?: number;
  note?: string;
  zenTts?: ZenTtsAccent;
};

/** カタカナ・ひらがな・長音符だけ（zen-tts エンジンの読みの検査と同じ文字） */
const KANA_RE = /^[\p{Script=Katakana}\p{Script=Hiragana}ー]+$/u;

const fieldOf = (prefix: string, key: string): string => `${prefix}${key}`;

/**
 * 1 件の検査（API の本文・ファイルの 1 件）。未知のキー・形の違いは 400（field つき）。
 * surface は checkSurface を通して NFKC にし、note は前後の空白を落とす。空の zenTts・空の note は省く
 */
export const checkAccentEntry = (raw: unknown, prefix = ''): AccentEntry => {
  const o = checkObject(raw, prefix.replace(/\.$/, ''));
  checkKeys(o, ENTRY_KEYS, prefix);
  const f = (k: string): string => fieldOf(prefix, k);
  if (o.surface === undefined) throw invalid(`${f('surface')} is required`, f('surface'));
  const surface = checkSurface(checkString(o.surface, f('surface')), f('surface'));
  if (o.reading === undefined) throw invalid(`${f('reading')} is required`, f('reading'));
  const reading = checkString(o.reading, f('reading'));
  if (!KANA_RE.test(reading) || charCount(reading) > MAX_ACCENT_READING_CHARS) throw invalid(`${f('reading')} must be kana`, f('reading'));
  const out: AccentEntry = { surface, reading };
  if (o.accent !== undefined) out.accent = checkInt(o.accent, f('accent'), 0, 100);
  const note = checkNote(o.note, f('note'));
  if (note !== undefined) out.note = note;
  if (o.zenTts !== undefined) {
    const zf = f('zenTts');
    const z = checkObject(o.zenTts, zf);
    checkKeys(z, ZEN_TTS_ACCENT_KEYS, `${zf}.`);
    // 範囲の検査は zen-tts エンジンのものを使う（surface・reading は上で検査済み）
    const checked = checkDictEntry({ ...z, surface, reading }, zf);
    const zenTts: ZenTtsAccent = {};
    for (const k of ZEN_TTS_ACCENT_KEYS) if (checked[k] !== undefined) (zenTts as Record<string, unknown>)[k] = checked[k];
    if (Object.keys(zenTts).length > 0) out.zenTts = zenTts;
  }
  return out;
};

/** ファイルの中身を検査する。形が合わなければ Error */
const parseFile = (text: string): AccentEntry[] => {
  const data = JSON.parse(text) as { version?: unknown; entries?: unknown };
  if (!data || typeof data !== 'object' || data.version !== 1) throw new Error('version must be 1');
  if (!Array.isArray(data.entries)) throw new Error('entries must be an array');
  const keys = new Set<string>();
  return data.entries.map((e: unknown, i: number) => {
    const entry = checkAccentEntry(e, `entries[${i}].`);
    const key = surfaceKey(entry.surface);
    if (keys.has(key)) throw new Error(`entries[${i}] is a duplicate of another entry`);
    keys.add(key);
    return entry;
  });
};

const byKey = (a: AccentEntry, b: AccentEntry): number => {
  const [x, y] = [surfaceKey(a.surface), surfaceKey(b.surface)];
  return x < y ? -1 : x > y ? 1 : 0;
};

export class AccentStore {
  readonly path: string;
  /** surface のキーの順（読み辞書の一覧と同じ並び） */
  private entries: AccentEntry[];
  private writing: Promise<void> = Promise.resolve();

  private constructor(path: string, entries: AccentEntry[]) {
    this.path = path;
    this.entries = entries.sort(byKey);
  }

  static async load(dataDir: string): Promise<AccentStore> {
    const path = join(dataDir, 'accents.json');
    let entries: AccentEntry[] = [];
    let text: string | null = null;
    try {
      text = await readFile(path, 'utf8');
      entries = parseFile(text);
    } catch (e) {
      if (text !== null || (e as NodeJS.ErrnoException).code !== 'ENOENT') {
        entries = [];
        await rename(path, `${path}.broken`).catch(() => {});
        log.error('accents.json is unreadable; starting with an empty accent dictionary', { err: e });
      }
    }
    return new AccentStore(path, entries);
  }

  /** 全件（surface のキーの順） */
  list(): AccentEntry[] {
    return structuredClone(this.entries);
  }

  get size(): number {
    return this.entries.length;
  }

  /** 中身の sha256（hex） */
  version(): string {
    return createHash('sha256').update(this.entries.map(e => JSON.stringify(e)).join('\n')).digest('hex');
  }

  get(surface: string): AccentEntry | null {
    const key = surfaceKey(surface);
    const e = this.entries.find(x => surfaceKey(x.surface) === key);
    return e ? structuredClone(e) : null;
  }

  /** 1 件まるごと置き換える（検査済みのもの）。直前の 1 件（無ければ null）を返す。新しい語で MAX_ACCENTS 件を超えるなら 400 */
  async set(entry: AccentEntry): Promise<AccentEntry | null> {
    const key = surfaceKey(entry.surface);
    const previous = this.get(entry.surface);
    if (previous === null && this.entries.length >= MAX_ACCENTS) throw invalid(`too many accent entries (up to ${MAX_ACCENTS})`);
    this.entries = [...this.entries.filter(x => surfaceKey(x.surface) !== key), structuredClone(entry)].sort(byKey);
    await this.save();
    return previous;
  }

  /** 消す。消した 1 件を返す。無ければ null */
  async delete(surface: string): Promise<AccentEntry | null> {
    const previous = this.get(surface);
    if (previous === null) return null;
    const key = surfaceKey(surface);
    this.entries = this.entries.filter(x => surfaceKey(x.surface) !== key);
    await this.save();
    return previous;
  }

  private save(): Promise<void> {
    const body = `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`;
    // 書き込みは順に（後の変更が先の変更に上書きされないように）
    this.writing = this.writing.catch(() => {}).then(() => writeAtomic(this.path, body, 0o600));
    return this.writing;
  }
}
