import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ApiError } from '../src/errors.ts';
import { configureLog, setLogSink } from '../src/log.ts';
import { AccentStore, checkAccentEntry, MAX_ACCENTS } from '../src/text/accents.ts';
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

const rejects = (raw: unknown, field: string | undefined, message?: string): void => {
  assert.throws(
    () => checkAccentEntry(raw),
    (e: unknown) => e instanceof ApiError && e.status === 400 && e.field === field && (message === undefined || e.message === message),
    JSON.stringify(raw),
  );
};

test('checkAccentEntry: 正しい形。surface は NFKC、空の zenTts・空白だけの note は省く', () => {
  assert.deepEqual(checkAccentEntry({ surface: '明日', reading: 'アス' }), { surface: '明日', reading: 'アス' });
  assert.deepEqual(
    checkAccentEntry({
      surface: 'ＡＢＣ　明日', reading: 'あすー', accent: 0, note: ' メモ ',
      zenTts: { phrase: 'split', strength: 0, contour: [-3, 3], pitch: [-24, 24], length: [0.1, 10] },
    }),
    {
      surface: 'ABC 明日', reading: 'あすー', accent: 0, note: 'メモ',
      zenTts: { phrase: 'split', strength: 0, contour: [-3, 3], pitch: [-24, 24], length: [0.1, 10] },
    },
  );
  assert.deepEqual(checkAccentEntry({ surface: '明日', reading: 'アス', accent: 100, zenTts: {}, note: '  ' }), { surface: '明日', reading: 'アス', accent: 100 });
  assert.equal(checkAccentEntry({ surface: '明日', reading: 'ア'.repeat(100) }).reading.length, 100);
});

test('checkAccentEntry: 検査（400 と field）', () => {
  const ok = { surface: '明日', reading: 'アス' };
  for (const reading of ['asu', 'アス1', 'ア ス', '明日', '', 'ア'.repeat(101), 'ア・ス']) rejects({ ...ok, reading }, 'reading', 'reading must be kana');
  rejects({ ...ok, reading: 1 }, 'reading');
  rejects({ surface: '明日' }, 'reading', 'reading is required');
  rejects({ reading: 'アス' }, 'surface', 'surface is required');
  rejects({ ...ok, surface: '' }, 'surface');
  rejects({ ...ok, surface: 'あ'.repeat(101) }, 'surface');
  for (const accent of [-1, 101, 1.5, '1', null]) rejects({ ...ok, accent }, 'accent');
  rejects({ ...ok, note: 'あ'.repeat(201) }, 'note', 'note must be 1 to 200 characters');
  rejects({ ...ok, note: 'a\nb' }, 'note');
  rejects({ ...ok, extra: 1 }, 'extra', 'unknown field extra');
  rejects({ ...ok, zenTts: [] }, 'zenTts');
  rejects({ ...ok, zenTts: { accent: 1 } }, 'zenTts.accent', 'unknown field zenTts.accent');
  rejects({ ...ok, zenTts: { speed: 1 } }, 'zenTts.speed');
  rejects({ ...ok, zenTts: { phrase: 'x' } }, 'zenTts.phrase');
  rejects({ ...ok, zenTts: { strength: 2.1 } }, 'zenTts.strength');
  rejects({ ...ok, zenTts: { contour: [3.1] } }, 'zenTts.contour[0]');
  rejects({ ...ok, zenTts: { pitch: [0, -25] } }, 'zenTts.pitch[1]');
  rejects({ ...ok, zenTts: { length: [0.05] } }, 'zenTts.length[0]');
  rejects({ ...ok, zenTts: { length: 1 } }, 'zenTts.length');
  rejects(null, undefined);
});

test('set → 読み直し → 同じ内容。並びはキーの順、version は中身で変わる、0600', async () => {
  capture();
  const { dir, cleanup } = await tempDir();
  try {
    const s = await AccentStore.load(dir);
    assert.deepEqual(s.list(), []);
    const v0 = s.version();
    assert.equal(await s.set({ surface: '明日', reading: 'アス', accent: 2 }), null);
    const v1 = s.version();
    assert.notEqual(v1, v0);
    assert.match(v1, /^[0-9a-f]{64}$/);
    await s.set({ surface: 'Apple', reading: 'アップル', zenTts: { contour: [1, 0, -1] } });
    await s.set({ surface: 'banana', reading: 'バナナ' });
    assert.deepEqual(s.list().map(e => e.surface), ['Apple', 'banana', '明日']);
    assert.equal((await stat(s.path)).mode & 0o777, 0o600);
    const again = await AccentStore.load(dir);
    assert.deepEqual(again.list(), s.list());
    assert.equal(again.version(), s.version());
    const file = JSON.parse(await readFile(s.path, 'utf8')) as { version: number; entries: unknown[] };
    assert.equal(file.version, 1);
    assert.equal(file.entries.length, 3);
    // note だけ変えても version は変わる
    const before = s.version();
    await s.set({ surface: 'banana', reading: 'バナナ', note: 'メモ' });
    assert.notEqual(s.version(), before);
  } finally {
    await cleanup();
  }
});

test('同じ語の判定は NFKC + 大文字小文字の同一視。set は全体を置き換え、previous を返す。delete', async () => {
  capture();
  const { dir, cleanup } = await tempDir();
  try {
    const s = await AccentStore.load(dir);
    await s.set({ surface: 'Apple', reading: 'アップル', accent: 1, zenTts: { strength: 1 } });
    const prev = await s.set({ surface: 'ＡＰＰＬＥ'.normalize('NFKC'), reading: 'アップル' });
    assert.deepEqual(prev, { surface: 'Apple', reading: 'アップル', accent: 1, zenTts: { strength: 1 } });
    assert.deepEqual(s.list(), [{ surface: 'APPLE', reading: 'アップル' }]);
    assert.deepEqual(s.get('ａｐｐｌｅ'), { surface: 'APPLE', reading: 'アップル' });
    assert.equal(s.get('Banana'), null);
    assert.equal(await s.delete('Banana'), null);
    assert.deepEqual(await s.delete('ａｐｐｌｅ'), { surface: 'APPLE', reading: 'アップル' });
    assert.deepEqual(s.list(), []);
    // 返したものを変えても中身は変わらない
    await s.set({ surface: 'x', reading: 'エックス' });
    s.list()[0]!.reading = 'ワイ';
    assert.equal(s.get('x')!.reading, 'エックス');
  } finally {
    await cleanup();
  }
});

test(`${MAX_ACCENTS} 件まで: 新しい語は 400（field なし）、既存の語の更新は通る`, async () => {
  capture();
  const { dir, cleanup } = await tempDir();
  try {
    const entries = Array.from({ length: MAX_ACCENTS }, (_, i) => ({ surface: `w${i}`, reading: 'ダブリュー' }));
    await writeFile(join(dir, 'accents.json'), JSON.stringify({ version: 1, entries }));
    const s = await AccentStore.load(dir);
    assert.equal(s.size, MAX_ACCENTS);
    await assert.rejects(
      s.set({ surface: 'more', reading: 'モア' }),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.field === undefined && e.message === `too many accent entries (up to ${MAX_ACCENTS})`,
    );
    assert.equal(s.get('more'), null);
    assert.deepEqual(await s.set({ surface: 'W5', reading: 'ダブリュー', accent: 1 }), { surface: 'w5', reading: 'ダブリュー' });
    await s.delete('w0');
    assert.equal(await s.set({ surface: 'more', reading: 'モア' }), null);
  } finally {
    await cleanup();
  }
});

test('壊れたファイル: .broken に退避して空で始め、error を 1 行', async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const path = join(dir, 'accents.json');
    for (const [name, body] of [
      ['JSON でない', '{bad'],
      ['version 違い', JSON.stringify({ version: 2, entries: [] })],
      ['entries が配列でない', JSON.stringify({ version: 1, entries: {} })],
      ['読みがかなでない', JSON.stringify({ version: 1, entries: [{ surface: 'a', reading: 'a' }] })],
      ['未知のキー', JSON.stringify({ version: 1, entries: [{ surface: 'a', reading: 'ア', x: 1 }] })],
      ['同じ語が 2 件', JSON.stringify({ version: 1, entries: [{ surface: 'a', reading: 'ア' }, { surface: 'A', reading: 'エー' }] })],
    ] as const) {
      const log = capture();
      await writeFile(path, body);
      const s = await AccentStore.load(dir);
      assert.deepEqual(s.list(), [], name);
      assert.ok(!existsSync(path), name);
      assert.equal(await readFile(`${path}.broken`, 'utf8'), body, name);
      const errors = log.filter(l => l.level === 'error');
      assert.equal(errors.length, 1, name);
      assert.equal(errors[0]!.msg, 'accents.json is unreadable; starting with an empty accent dictionary');
      // その後の set で正しく書く
      await s.set({ surface: '明日', reading: 'アス' });
      assert.deepEqual((await AccentStore.load(dir)).list(), [{ surface: '明日', reading: 'アス' }], name);
    }
  } finally {
    await cleanup();
  }
});

test('ファイルが無ければ空で、ログも出さない', async () => {
  const log = capture();
  const { dir, cleanup } = await tempDir();
  try {
    const s = await AccentStore.load(dir);
    assert.deepEqual(s.list(), []);
    assert.equal(log.length, 0);
    assert.ok(!existsSync(join(dir, 'accents.json.broken')));
  } finally {
    await cleanup();
  }
});
