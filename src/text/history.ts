/**
 * 辞書の変更履歴（データディレクトリの dictionary-history.jsonl、権限 0600。1 行 1 件の JSON を追記）。
 * 読み辞書（kind: reading。読みの文字列）とアクセント辞書（kind: accent。1 件まるごと）の変更を同じファイルに残す。
 *
 * - 起動時に 1 回読み、最新 MAX_HISTORY 件をメモリに持つ。読めない行・形の違う行は飛ばす（warn 1 行）
 * - 追記で行数が MAX_HISTORY を超えたら、新しい MAX_HISTORY 件だけを原子的に書き直す（行数はメモリに持つ）
 * - 書き込みに失敗しても例外を外に出さない（warn 1 行。辞書の変更は成功させる）。メモリ上の履歴には足す
 */
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { invalid } from '../errors.ts';
import { log } from '../log.ts';
import { writeAtomic } from '../settings.ts';
import type { AccentEntry } from './accents.ts';

/** ファイルとメモリに残す件数 */
export const MAX_HISTORY = 1000;
/** note・context の上限（コードポイント数） */
export const MAX_NOTE_CHARS = 200;
export const HISTORY_KINDS = ['reading', 'accent'] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];
export type HistoryAction = 'set' | 'delete';
export type HistoryVia = 'http' | 'mcp';
export type HistoryActor = { type: 'admin' } | { type: 'token'; id: string; label: string };

type HistoryBase = {
  id: string;
  at: string;
  action: HistoryAction;
  surface: string;
  actor: HistoryActor;
  via: HistoryVia;
  note?: string;
  context?: string;
};

/** 読み辞書の変更 */
export type ReadingHistoryEntry = HistoryBase & {
  kind: 'reading';
  /** set の新しい読み。delete は null */
  reading: string | null;
  /** 直前のユーザー辞書の読み（無ければ null。組み込み辞書の読みは入れない） */
  previous: string | null;
};

/** アクセント辞書の変更 */
export type AccentHistoryEntry = HistoryBase & {
  kind: 'accent';
  /** set の新しい 1 件まるごと。delete は null */
  value: AccentEntry | null;
  /** 直前の 1 件まるごと（無ければ null） */
  previous: AccentEntry | null;
};

export type HistoryEntry = ReadingHistoryEntry | AccentHistoryEntry;

/** append に渡す形（id・at は付ける） */
export type HistoryInput = Omit<ReadingHistoryEntry, 'id' | 'at'> | Omit<AccentHistoryEntry, 'id' | 'at'>;

const ID_RE = /^[0-9a-f]{12}$/;
const TOKEN_ID_RE = /^[0-9a-f]{8}$/;

/** 秒精度の ISO（tokens.ts の iso と同じ形） */
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

/** アクセント辞書の 1 件か null（中身の範囲までは見ない） */
const isAccentOrNull = (v: unknown): boolean => {
  if (v === null) return true;
  const e = v as Record<string, unknown>;
  return !!e && typeof e === 'object' && !Array.isArray(e) && typeof e.surface === 'string' && typeof e.reading === 'string';
};

/**
 * note・context の検査。前後の空白を落とし、空なら undefined（項目ごと省く）。
 * 200 字（コードポイント数）を超える・制御文字（改行・タブを含む）を含むなら 400（field つき）
 */
export const checkNote = (v: unknown, field: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw invalid(`${field} must be a string`, field);
  if (/\p{Cc}/u.test(v)) throw invalid(`${field} must not contain control characters`, field);
  const s = v.trim();
  if (!s) return undefined;
  if ([...s].length > MAX_NOTE_CHARS) throw invalid(`${field} must be 1 to ${MAX_NOTE_CHARS} characters`, field);
  return s;
};

const isActor = (v: unknown): v is HistoryActor => {
  const a = v as Record<string, unknown> | null;
  if (!a || typeof a !== 'object') return false;
  if (a.type === 'admin') return true;
  return a.type === 'token' && typeof a.id === 'string' && TOKEN_ID_RE.test(a.id) && typeof a.label === 'string';
};

/** 1 行を読む。形が違えば null */
const parseLine = (line: string): HistoryEntry | null => {
  let r: Record<string, unknown> | null;
  try {
    r = JSON.parse(line) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  const ok =
    !!r && typeof r === 'object' && !Array.isArray(r) &&
    typeof r.id === 'string' && ID_RE.test(r.id) &&
    typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at)) &&
    (r.action === 'set' || r.action === 'delete') && typeof r.surface === 'string' &&
    // 種類ごとの形（reading は読みの文字列、accent は 1 件まるごと）
    ((r.kind === 'reading' && isStrOrNull(r.reading) && isStrOrNull(r.previous)) ||
      (r.kind === 'accent' && isAccentOrNull(r.value) && isAccentOrNull(r.previous))) &&
    isActor(r.actor) && (r.via === 'http' || r.via === 'mcp') &&
    (r.note === undefined || typeof r.note === 'string') && (r.context === undefined || typeof r.context === 'string');
  return ok ? (r as HistoryEntry) : null;
};

export class DictionaryHistory {
  readonly path: string;
  /** 古い順。最新 MAX_HISTORY 件 */
  private entries: HistoryEntry[];
  /** ファイルの行数（読めない行を含む） */
  private lines: number;
  private readonly now: () => number;
  private writing: Promise<void> = Promise.resolve();

  private constructor(path: string, entries: HistoryEntry[], lines: number, now: () => number) {
    this.path = path;
    this.entries = entries;
    this.lines = lines;
    this.now = now;
  }

  static async load(dataDir: string, now: () => number = Date.now): Promise<DictionaryHistory> {
    const path = join(dataDir, 'dictionary-history.jsonl');
    let text = '';
    try {
      text = await readFile(path, 'utf8');
    } catch (e) {
      // 読めなくても起動は止めない（辞書の変更は履歴なしでも続ける）
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('cannot read dictionary-history.jsonl', { err: e });
    }
    const lines = text.split('\n').filter(l => l.trim());
    const entries: HistoryEntry[] = [];
    let skipped = 0;
    for (const line of lines) {
      const e = parseLine(line);
      if (e) entries.push(e);
      else skipped++;
    }
    if (skipped > 0) log.warn('dictionary-history.jsonl has unreadable lines; skipped', { count: skipped });
    return new DictionaryHistory(path, entries.slice(-MAX_HISTORY), lines.length, now);
  }

  /** 新しい順に limit 件。kind を渡せばその種類だけ */
  list(limit: number, kind?: HistoryKind): HistoryEntry[] {
    const out: HistoryEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i]!;
      if (kind === undefined || e.kind === kind) out.push(structuredClone(e));
    }
    return out;
  }

  /** 1 件足す。reject しない（書けなければ warn 1 行で、メモリには足す） */
  async append(input: HistoryInput): Promise<HistoryEntry> {
    const id = randomBytes(6).toString('hex');
    const at = iso(this.now());
    const { action, surface } = input;
    const meta = {
      actor: input.actor,
      via: input.via,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.context !== undefined ? { context: input.context } : {}),
    };
    // キーの順は id, at, kind, action, surface, reading（accent は value）, previous, actor, via, note, context
    const entry: HistoryEntry =
      input.kind === 'reading'
        ? { id, at, kind: 'reading', action, surface, reading: input.reading, previous: input.previous, ...meta }
        : { id, at, kind: 'accent', action, surface, value: input.value, previous: input.previous, ...meta };
    this.entries.push(entry);
    if (this.entries.length > MAX_HISTORY) this.entries = this.entries.slice(-MAX_HISTORY);
    // 書き込みは順に。書き直しの中身は足した時点のもの（後の追記と重ならないように）
    const snapshot = this.entries.slice();
    this.writing = this.writing.then(() => this.write(entry, snapshot));
    await this.writing;
    return structuredClone(entry);
  }

  private async write(entry: HistoryEntry, snapshot: HistoryEntry[]): Promise<void> {
    try {
      if (this.lines + 1 > MAX_HISTORY) {
        const body = snapshot.map(e => `${JSON.stringify(e)}\n`).join('');
        await writeAtomic(this.path, body, 0o600);
        this.lines = snapshot.length;
      } else {
        await mkdir(dirname(this.path), { recursive: true });
        await appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        this.lines++;
      }
    } catch (e) {
      log.warn('cannot write dictionary-history.jsonl', { err: e });
    }
  }
}
