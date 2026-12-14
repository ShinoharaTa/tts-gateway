/**
 * 保存したアクセント辞書（text/accents.ts の共通形式）を zen-tts の accentDict に合成する（Engine.withAccents）。
 *
 * - 共通の surface・reading・accent と、zenTts（phrase・strength・contour・pitch・length）をそのまま辞書の項目に写す。note は渡さない
 * - 要求の accentDict が先。同じ語（読み辞書と同じ規則: NFKC + 大文字小文字を同一視）が要求にあれば保存分は渡さない
 * - 保存分は surface のキーの順に並べる（渡された順に依らず、同じ語の組なら同じオプション = 同じキャッシュキー）
 * - 件数の上限（MAX_ACCENT_DICT）は要求分だけ。保存分は別枠
 */
import type { AccentEntry } from '../../text/accents.ts';
import { ZEN_TTS_ACCENT_KEYS } from '../../text/accents.ts';
import { surfaceKey } from '../../text/readings.ts';
import type { AccentDictEntry, ZenTtsOptions } from './engine.ts';

/** 共通形式の 1 件 → zen-tts の辞書の 1 件 */
export const toDictEntry = (e: AccentEntry): AccentDictEntry => {
  const out: AccentDictEntry = { surface: e.surface, reading: e.reading };
  if (e.accent !== undefined) out.accent = e.accent;
  for (const k of ZEN_TTS_ACCENT_KEYS) {
    const v = e.zenTts?.[k];
    if (v !== undefined) (out as Record<string, unknown>)[k] = structuredClone(v);
  }
  return out;
};

const byKey = (a: AccentEntry, b: AccentEntry): number => {
  const [x, y] = [surfaceKey(a.surface), surfaceKey(b.surface)];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** opts（検査済み）に保存分を足した新しいオプション。足す語が無ければ opts をそのまま返す */
export const withAccents = (opts: ZenTtsOptions, entries: readonly AccentEntry[]): ZenTtsOptions => {
  const requested = new Set((opts.accentDict ?? []).map(e => surfaceKey(e.surface)));
  const seen = new Set<string>();
  const stored: AccentEntry[] = [];
  for (const e of [...entries].sort(byKey)) {
    const key = surfaceKey(e.surface);
    if (requested.has(key) || seen.has(key)) continue;
    seen.add(key);
    stored.push(e);
  }
  if (stored.length === 0) return opts;
  return { ...opts, accentDict: [...(opts.accentDict ?? []), ...stored.map(toDictEntry)] };
};
