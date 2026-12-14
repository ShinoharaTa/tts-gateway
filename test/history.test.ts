import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ApiError } from '../src/errors.ts';
import { configureLog, setLogSink } from '../src/log.ts';
import { checkNote, DictionaryHistory, MAX_HISTORY, type HistoryInput } from '../src/text/history.ts';
import { tempDir } from './helpers.ts';

type Line = { level: string; msg: string; [k: string]: unknown };

const capture = (): Line[] => {
  const lines: Line[] = [];
  configureLog({ LOG_FORMAT: 'json', LOG_LEVEL: 'debug' });
  setLogSink((_stream, line) => lines.push(JSON.parse(line) as Line));
  return lines;
};

afterEach(() => {
  setLogSink(null);
  configureLog({});
});

const T0 = Date.parse('2026-01-01T00:00:00Z');

const input = (surface: string, over: Partial<HistoryInput> = {}): HistoryInput => ({
  kind: 'reading', action: 'set', surface, reading: 'フー', previous: null, actor: { type: 'admin' }, via: 'http', ...over,
});

const fileLines = async (path: string): Promise<string[]> => (await readFile(path, 'utf8')).split('\n').filter(Boolean);

test('append: 形・時刻・新しい順・ファイルは 0600 の JSONL', async () => {
  capture();
  const { dir, cleanup } = await tempDir();
  try {
    let t = T0 + 1500;
    const h = await DictionaryHistory.load(dir, () => t);
    assert.deepEqual(h.list(10), []);
    const a = await h.append(input('Foo', { note: 'メモ' }));
    t += 1000;
    await h.append(input('Foo', { reading: 'フウ', previous: 'フー', actor: { type: 'token', id: '0123abcd', label: 'bot' }, context: '文' }));
    t += 1000;
    await h.append({ kind: 'accent', action: 'delete', surface: 'Foo', value: null, previous: { surface: 'Foo', reading: 'フウ' }, actor: { type: 'admin' }, via: 'http' });
    assert.match(a.id, /^[0-9a-f]{12}$/);
    assert.equal(a.at, '2026-01-01T00:00:01Z');
    assert.deepEqual(Object.keys(a), ['id', 'at', 'kind', 'action', 'surface', 'reading', 'previous', 'actor', 'via', 'note']);
    const list = h.list(10);
    assert.deepEqual(list.map(e => e.at), ['2026-01-01T00:00:03Z', '2026-01-01T00:00:02Z', '2026-01-01T00:00:01Z']);
    assert.deepEqual(h.list(10, 'reading').map(e => e.previous), ['フー', null]);
    assert.equal(h.list(1).length, 1);
    assert.deepEqual(list[1]!.actor, { type: 'token', id: '0123abcd', label: 'bot' });
    assert.equal(list[1]!.context, '文');
    assert.ok(!('note' in list[1]!));
    assert.equal((await stat(h.path)).mode & 0o777, 0o600);
    const lines = await fileLines(h.path);
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[0]!), a);
    // 読み直しても同じ
    const again = await DictionaryHistory.load(dir);
    assert.deepEqual(again.list(10), list);
  } finally {
    await cleanup();
  }
});

test('append: 書けなくても reject せず warn 1 行、メモリには足す', async () => {
  const log = capture();
  const { dir, cleanup } = await tempDir();
  try {
    const h = await DictionaryHistory.load(dir);
    await mkdir(h.path);
    const e = await h.append(input('Foo'));
    assert.equal(h.list(10)[0]!.id, e.id);
    const warns = log.filter(l => l.level === 'warn');
    assert.equal(warns.length, 1);
    assert.equal(warns[0]!.msg, 'cannot write dictionary-history.jsonl');
  } finally {
    await cleanup();
  }
});

test(`${MAX_HISTORY + 1} 件目で最古の 1 件が消え、読み直しても ${MAX_HISTORY} 件`, async () => {
  capture();
  const { dir, cleanup } = await tempDir();
  try {
    const h = await DictionaryHistory.load(dir);
    for (let i = 0; i < MAX_HISTORY; i++) await h.append(input(`w${i}`));
    assert.equal((await fileLines(h.path)).length, MAX_HISTORY);
    await h.append(input(`w${MAX_HISTORY}`));
    const lines = await fileLines(h.path);
    assert.equal(lines.length, MAX_HISTORY);
    assert.equal(JSON.parse(lines[0]!).surface, 'w1');
    assert.equal(JSON.parse(lines.at(-1)!).surface, `w${MAX_HISTORY}`);
    assert.equal((await stat(h.path)).mode & 0o777, 0o600);
    const list = h.list(MAX_HISTORY + 10);
    assert.equal(list.length, MAX_HISTORY);
    assert.equal(list.at(-1)!.surface, 'w1');
    // 次の追記でも新しい 1,000 件だけが残る
    await h.append(input('next'));
    const after = await fileLines(h.path);
    assert.equal(after.length, MAX_HISTORY);
    assert.equal(JSON.parse(after[0]!).surface, 'w2');
    const again = await DictionaryHistory.load(dir);
    assert.equal(again.list(MAX_HISTORY + 10).length, MAX_HISTORY);
    assert.equal(again.list(1)[0]!.surface, 'next');
  } finally {
    await cleanup();
  }
});

test('load: 壊れた行・形の違う行は飛ばして warn 1 行。ファイルが無ければ空', async () => {
  const log = capture();
  const { dir, cleanup } = await tempDir();
  try {
    const h = await DictionaryHistory.load(dir);
    assert.deepEqual(h.list(10), []);
    assert.equal(log.length, 0);
    const good = await h.append(input('Foo'));
    const path = join(dir, 'dictionary-history.jsonl');
    await writeFile(path, `{not json\n${JSON.stringify(good)}\n${JSON.stringify({ ...good, kind: 'x' })}\n[]\n\n`);
    const again = await DictionaryHistory.load(dir);
    assert.deepEqual(again.list(10), [good]);
    const warns = log.filter(l => l.level === 'warn');
    assert.equal(warns.length, 1);
    assert.equal(warns[0]!.count, 3);
  } finally {
    await cleanup();
  }
});

test('checkNote: trim、空は省く、200 字まで（コードポイント）、制御文字は 400', () => {
  assert.equal(checkNote(undefined, 'note'), undefined);
  assert.equal(checkNote('  ', 'note'), undefined);
  assert.equal(checkNote(' メモ ', 'note'), 'メモ');
  assert.equal(checkNote('😀'.repeat(200), 'note'), '😀'.repeat(200));
  for (const [v, message] of [
    ['あ'.repeat(201), 'note must be 1 to 200 characters'],
    ['a\nb', 'note must not contain control characters'],
    ['a\tb', 'note must not contain control characters'],
    [1, 'note must be a string'],
  ] as const) {
    assert.throws(() => checkNote(v, 'note'), (e: unknown) => e instanceof ApiError && e.status === 400 && e.field === 'note' && e.message === message);
  }
});

test('kind: accent の行は value・previous に 1 件まるごと。読み込み時の形の検査は kind ごと', async () => {
  const log = capture();
  const { dir, cleanup } = await tempDir();
  try {
    const h = await DictionaryHistory.load(dir, () => T0);
    const value = { surface: '明日', reading: 'アス', accent: 2, zenTts: { contour: [1, 0] } };
    const a = await h.append({ kind: 'accent', action: 'set', surface: '明日', value, previous: null, actor: { type: 'admin' }, via: 'mcp', note: 'n' });
    assert.deepEqual(Object.keys(a), ['id', 'at', 'kind', 'action', 'surface', 'value', 'previous', 'actor', 'via', 'note']);
    assert.deepEqual(a.kind === 'accent' && a.value, value);
    const r = await h.append(input('Foo'));
    const path = join(dir, 'dictionary-history.jsonl');
    const bad = [
      // accent なのに読みの文字列
      { ...a, value: 'アス' },
      { ...a, previous: 'アス' },
      { ...a, value: undefined },
      { ...a, value: { surface: '明日' } },
      // reading なのに 1 件まるごと
      { ...r, reading: value },
      { ...r, previous: value },
    ];
    await writeFile(path, [a, r, ...bad].map(e => JSON.stringify(e)).join('\n') + '\n');
    const again = await DictionaryHistory.load(dir);
    assert.deepEqual(again.list(10), [r, a]);
    assert.deepEqual(again.list(10, 'accent'), [a]);
    assert.equal(log.filter(l => l.level === 'warn')[0]!.count, bad.length);
  } finally {
    await cleanup();
  }
});
