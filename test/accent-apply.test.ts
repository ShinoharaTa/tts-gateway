import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { AudioCache } from '../src/cache.ts';
import { PACKAGE_DIR } from '../src/config.ts';
import { withAccents } from '../src/engines/zen-tts/accents.ts';
import { validateZenTtsOptions, ZenTtsEngine } from '../src/engines/zen-tts/engine.ts';
import { Registry } from '../src/models/registry.ts';
import { SynthQueue } from '../src/queue.ts';
import { SettingsStore } from '../src/settings.ts';
import { Synthesizer } from '../src/synthesize.ts';
import { AccentStore } from '../src/text/accents.ts';
import { Dictionary } from '../src/text/readings.ts';
import { FakeEngine, installedModel, tempDir } from './helpers.ts';

/**
 * 偽のエンジンに zen-tts の検査（accentDict を受ける）と withAccents を付ける。zenTts: false なら付けない（withAccents を持たないエンジン）
 */
const setup = async (o: { zenTts?: boolean } = {}) => {
  const { dir, cleanup } = await tempDir();
  const dataDir = join(dir, 'data');
  const settings = await SettingsStore.load(dataDir);
  const registry = await Registry.load(dataDir, () => '.fake');
  await registry.add(installedModel('zen-tts', 'marine'));
  const engine = new FakeEngine();
  engine.registry = registry;
  if (o.zenTts !== false) Object.assign(engine, { validateOptions: validateZenTtsOptions, withAccents });
  const cache = new AudioCache({ dir: join(dir, 'cache'), maxBytes: () => 1e9, ttlMs: () => 1e12 });
  await cache.init();
  const dictionary = await Dictionary.load(join(PACKAGE_DIR, 'dict', 'readings.tsv'), join(dataDir, 'readings.tsv'));
  const accents = await AccentStore.load(dataDir);
  const synth = new Synthesizer({
    engines: new Map([[engine.id, engine]]), registry, settings, cache, queue: new SynthQueue({ concurrency: 1, max: 8 }),
    dictionary, accents, maxChars: 2000, timeoutSec: 60, ffmpeg: 'false',
  });
  return { synth, engine, dictionary, accents, cleanup };
};

const ASHITA = { surface: '明日', reading: 'アシタ', accent: 3 };

test('accentHits: 保存した語は、それを含む文でだけ source: user で出る', async () => {
  const { synth, accents, cleanup } = await setup();
  try {
    assert.deepEqual(synth.normalizeWithAccents({ text: '明日は晴れ' }).accentHits, []);
    await accents.set({ ...ASHITA, note: 'メモ' });
    const n = synth.normalizeWithAccents({ text: '明日は晴れ' });
    assert.deepEqual(n.accentHits, [{ surface: '明日', reading: 'アシタ', accent: 3, source: 'user' }]);
    // normalize の他の項目は変えない
    const { accentHits: _, ...rest } = n;
    assert.deepEqual(rest, synth.normalize({ text: '明日は晴れ' }));
    assert.deepEqual(synth.normalizeWithAccents({ text: '今日は晴れ' }).accentHits, []);
  } finally {
    await cleanup();
  }
});

test('accentHits: 同じ語を要求の accentDict で渡すと request だけ。文に含まれない要求の語は出さない', async () => {
  const { synth, engine, accents, cleanup } = await setup();
  try {
    await accents.set(ASHITA);
    const accentDict = [{ surface: '明日', reading: 'アス' }, { surface: '雨', reading: 'アメ', accent: 1 }];
    const body = { text: '明日は晴れ', zenTts: { accentDict } };
    assert.deepEqual(synth.normalizeWithAccents(body).accentHits, [{ surface: '明日', reading: 'アス', source: 'request' }]);
    // エンジンには要求の accentDict がそのまま渡る（保存分は足さない）
    await synth.synthesize({ ...body, cache: false });
    assert.deepEqual(engine.calls[0]!.opts, { accentDict });
  } finally {
    await cleanup();
  }
});

test('accentHits: dictionary: false なら保存分は出ず、エンジンにも渡らない（要求の accentDict は効く）', async () => {
  const { synth, engine, accents, cleanup } = await setup();
  try {
    await accents.set(ASHITA);
    await accents.set({ surface: '晴れ', reading: 'ハレ', accent: 1 });
    assert.deepEqual(synth.normalizeWithAccents({ text: '明日は晴れ', dictionary: false }).accentHits, []);
    const accentDict = [{ surface: '晴れ', reading: 'ハレ', accent: 2 }];
    assert.deepEqual(synth.normalizeWithAccents({ text: '明日は晴れ', dictionary: false, zenTts: { accentDict } }).accentHits, [
      { surface: '晴れ', reading: 'ハレ', accent: 2, source: 'request' },
    ]);
    await synth.synthesize({ text: '明日は晴れ', dictionary: false, cache: false });
    assert.deepEqual(engine.calls[0]!.opts, {});
  } finally {
    await cleanup();
  }
});

test('キャッシュキー: 保存した語を含まない文は登録の前後で同じ、含む文は登録・変更で変わり、削除で戻る', async () => {
  const { synth, accents, cleanup } = await setup();
  try {
    const key = async (text: string): Promise<string> => (await synth.synthesize({ text })).key;
    const today0 = await key('今日は晴れ');
    const tomorrow0 = await key('明日は晴れ');
    await accents.set(ASHITA);
    assert.equal(await key('今日は晴れ'), today0);
    assert.equal((await synth.synthesize({ text: '今日は晴れ' })).cache, 'hit');
    const tomorrow1 = await key('明日は晴れ');
    assert.notEqual(tomorrow1, tomorrow0);
    await accents.set({ ...ASHITA, accent: 0 });
    const tomorrow2 = await key('明日は晴れ');
    assert.notEqual(tomorrow2, tomorrow1);
    assert.notEqual(tomorrow2, tomorrow0);
    // メモだけの変更はエンジンに渡らないのでキーも変わらない
    await accents.set({ ...ASHITA, accent: 0, note: 'メモ' });
    assert.equal(await key('明日は晴れ'), tomorrow2);
    assert.equal(await key('今日は晴れ'), today0);
    await accents.delete('明日');
    assert.equal(await key('明日は晴れ'), tomorrow0);
    assert.equal((await synth.synthesize({ text: '明日は晴れ' })).cache, 'hit');
  } finally {
    await cleanup();
  }
});

test('キャッシュキー: 保存分が無ければ変更前と同じキー', async () => {
  // 期待値は変更前（origin/feature/accent-dictionary bbcee22）のコードで、同じ偽エンジン・同じ要求から求めたもの
  const { synth, cleanup } = await setup();
  try {
    const key = async (body: Record<string, unknown>): Promise<string> => (await synth.synthesize({ ...body, cache: false })).key;
    assert.equal(await key({ text: '明日は晴れ' }), 'b9841471b8a0a092ac900ccd988dc6f0aa05ebfae208149e975eb5436c932b39');
    assert.equal(
      await key({ text: 'GitHub の明日。', zenTts: { speed: 1.1, accentDict: [{ surface: '明日', reading: 'アス', accent: 0 }] } }),
      '4fe77f3c2d463ccb53ddbb6c3919682291ba76bb374692a6e58e84761bb3b415',
    );
  } finally {
    await cleanup();
  }
});

test('エンジンに渡るオプション: 文に含まれる語だけ、note なし、zenTts の項目を写す、surface の順', async () => {
  const { synth, engine, accents, cleanup } = await setup();
  try {
    // 登録の順と surface の順を逆にする
    await accents.set({ surface: '雨', reading: 'アメ', accent: 1, note: 'メモ', zenTts: { contour: [1, -1], phrase: 'split' } });
    await accents.set({ ...ASHITA, zenTts: { strength: 1.5, pitch: [0, 2, 0], length: [1, 1.2, 1] } });
    await accents.set({ surface: '雪', reading: 'ユキ', accent: 2 });
    await synth.synthesize({ text: '雨。明日。', cache: false });
    const want = {
      accentDict: [
        { surface: '明日', reading: 'アシタ', accent: 3, strength: 1.5, pitch: [0, 2, 0], length: [1, 1.2, 1] },
        { surface: '雨', reading: 'アメ', accent: 1, contour: [1, -1], phrase: 'split' },
      ],
    };
    assert.deepEqual(engine.calls.map(c => c.opts), [want, want]);
    // 文の順を変えても同じ並び・同じキー
    const a = await synth.synthesize({ text: '雨と明日。' });
    const b = await synth.synthesize({ text: '雨と明日。' });
    assert.equal(a.key, b.key);
    assert.deepEqual(engine.calls.at(-1)!.opts, want);
    assert.deepEqual(synth.normalizeWithAccents({ text: '雨と明日。' }).accentHits.map(h => h.surface), ['明日', '雨']);
    // 同じ語の規則（NFKC + 大文字小文字）。単語境界は見ない
    await accents.set({ surface: 'ok', reading: 'オーケー' });
    assert.deepEqual(synth.normalizeWithAccents({ text: 'ＯＫです。' }).accentHits.map(h => h.surface), ['ok']);
    assert.deepEqual(synth.normalizeWithAccents({ text: 'tokyo' }).accentHits.map(h => h.surface), ['ok']);
  } finally {
    await cleanup();
  }
});

test('件数: 要求の accentDict が 100 件でも、保存分は別枠で足す', async () => {
  const { synth, engine, accents, cleanup } = await setup();
  try {
    await accents.set(ASHITA);
    await accents.set({ surface: '雨', reading: 'アメ' });
    const accentDict = Array.from({ length: 100 }, (_, i) => ({ surface: `語${i}`, reading: 'ゴ' }));
    await synth.synthesize({ text: '明日は雨', zenTts: { accentDict }, cache: false });
    const dict = (engine.calls[0]!.opts as { accentDict: { surface: string }[] }).accentDict;
    assert.equal(dict.length, 102);
    assert.deepEqual(dict.slice(100).map(e => e.surface), ['明日', '雨']);
    assert.deepEqual(dict.slice(0, 100), accentDict);
  } finally {
    await cleanup();
  }
});

test('読み辞書が先に当たる語は、置き換えた後の文に残らないので渡らない', async () => {
  const { synth, engine, dictionary, accents, cleanup } = await setup();
  try {
    await dictionary.set('Foo', 'フー');
    await accents.set({ surface: 'foo', reading: 'フウ', accent: 1 });
    const n = synth.normalizeWithAccents({ text: 'Foo です' });
    assert.equal(n.spoken, 'フー です');
    assert.deepEqual(n.accentHits, []);
    await synth.synthesize({ text: 'Foo です', cache: false });
    assert.deepEqual(engine.calls[0]!.opts, {});
    // dictionary: false では保存分も使わない
    assert.deepEqual(synth.normalizeWithAccents({ text: 'Foo です', dictionary: false }).accentHits, []);
  } finally {
    await cleanup();
  }
});

test('withAccents を持たないエンジンでは保存分を無視し、accentHits は []', async () => {
  const { synth, engine, accents, cleanup } = await setup({ zenTts: false });
  try {
    const before = (await synth.synthesize({ text: '明日は晴れ' })).key;
    await accents.set(ASHITA);
    assert.deepEqual(synth.normalizeWithAccents({ text: '明日は晴れ' }).accentHits, []);
    const r = await synth.synthesize({ text: '明日は晴れ' });
    assert.equal(r.key, before);
    assert.equal(r.cache, 'hit');
    assert.deepEqual(engine.calls[0]!.opts, {});
  } finally {
    await cleanup();
  }
});

test('ZenTtsEngine.withAccents: 要求の語が勝ち、元のオプションは変えない', () => {
  const zen = new ZenTtsEngine({ registry: {} as Registry, settings: () => ({}) as never, poolSize: 1 });
  const opts = validateZenTtsOptions({ speed: 1.1, accentDict: [{ surface: 'ＡＢＣ', reading: 'エービーシー' }] });
  const copy = structuredClone(opts);
  const out = zen.withAccents(opts, [{ surface: 'abc', reading: 'アブク' }, { surface: '雨', reading: 'アメ', note: 'x' }]);
  assert.deepEqual(out, { speed: 1.1, accentDict: [{ surface: 'ＡＢＣ', reading: 'エービーシー' }, { surface: '雨', reading: 'アメ' }] });
  assert.deepEqual(opts, copy);
  // 足す語が無ければそのまま
  assert.equal(zen.withAccents(opts, []), opts);
});
