import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { PITCH_RANGE, SPEED_RANGE, STRENGTH_RANGE, ZenTtsEngine } from '../src/engines/zen-tts/engine.ts';
import { setLogSink } from '../src/log.ts';
import { createApp, createHandler } from '../src/server.ts';
import { cacheKey, type RenderParams } from '../src/synthesize.ts';
import { validateSynthRequest } from '../src/validate.ts';
import { FakeEngine, installedModel, tempDir } from './helpers.ts';

setLogSink(() => {});

// zenTts は本物（mapVoiceParams・validateOptions・sentenceCharLimit）。合成はしないので子プロセスは起動しない
const zen = new ZenTtsEngine({ registry: {} as never, settings: (() => ({})) as never, poolSize: 1 });
// mapVoiceParams を持たないエンジン（共通フィールドに対応しない）
const other = new FakeEngine('other', 'other');
const ctx = { engines: new Map([[zen.id, zen], [other.id, other]]), defaultEngine: 'zen-tts', maxChars: 100 };

const PARAMS: RenderParams = {
  format: 'wav', sampleRate: 44100, bitrate: undefined, volume: 0, sentencePauseMs: 250,
  leadingSilenceMs: 0, trailingSilenceMs: 0, trimSilence: true,
};
const keyOf = (body: Record<string, unknown>): string =>
  cacheKey({
    engine: { id: 'zen-tts', version: '1.3.0' },
    voice: installedModel('zen-tts', 'marine'),
    sentences: ['こんにちは。'],
    params: PARAMS,
    options: validateSynthRequest({ text: 'こんにちは', ...body }, ctx).options,
  });

const rejects = (body: Record<string, unknown>, field: string, message?: string): void => {
  assert.throws(
    () => validateSynthRequest({ text: 'a', ...body }, ctx),
    (e: unknown) => {
      assert.ok(e instanceof ApiError, String(e));
      assert.equal(e.status, 400, e.message);
      assert.equal(e.code, 'invalid_request');
      assert.equal(e.field, field, e.message);
      if (message !== undefined) assert.equal(e.message, message);
      return true;
    },
    JSON.stringify(body),
  );
};

test('共通フィールドは zenTts に畳み、同じキャッシュキーになる', () => {
  assert.equal(keyOf({ emotion: 'happy' }), keyOf({ zenTts: { emotion: { happy: 100 } } }));
  assert.equal(keyOf({ emotion: { happy: 70, neutral: 30 } }), keyOf({ zenTts: { emotion: { neutral: 30, happy: 70 } } }));
  assert.equal(keyOf({ emotionStrength: 1.3 }), keyOf({ zenTts: { strength: 1.3 } }));
  assert.equal(keyOf({ speed: 1.1 }), keyOf({ zenTts: { speed: 1.1 } }));
  assert.equal(keyOf({ pitch: -2 }), keyOf({ zenTts: { pitch: -2 } }));
  assert.equal(
    keyOf({ emotion: 'sad', emotionStrength: 0.5, speed: 0.8, pitch: 3, zenTts: { latin: false } }),
    keyOf({ zenTts: { emotion: { sad: 100 }, strength: 0.5, speed: 0.8, pitch: 3, latin: false } }),
  );
  assert.deepEqual(validateSynthRequest({ text: 'a', emotion: 'happy', speed: 1.1 }, ctx).options, { emotion: { happy: 100 }, speed: 1.1 });
  assert.notEqual(keyOf({ speed: 1.1 }), keyOf({ speed: 1.2 }));
});

test('共通フィールドなしの要求は変更前と同じキャッシュキー', () => {
  // 期待値は変更前（origin/main c1688d2）のコードで同じ入力から求めたもの
  const fixed = (body: Record<string, unknown>): string =>
    cacheKey({
      engine: { id: 'zen-tts', version: '1.3.0' },
      voice: { id: 'marine', source: { url: 'x', sha256: 'a'.repeat(64) } },
      sentences: ['こんにちは。'],
      params: PARAMS,
      options: validateSynthRequest({ text: 'a', ...body }, ctx).options,
    });
  assert.equal(fixed({}), 'd365664fc683a5bde60ff22015d541b38d15ac85f5cc71f63df7bcab082bd226');
  assert.equal(
    fixed({ zenTts: { emotion: { happy: 70, neutral: 30 }, strength: 1.2, speed: 1.1, pitch: 2 } }),
    '77da0e854dc22ce10d8254ff27f46f5da52e13aa70ff994e007e8fa9081feb35',
  );
  // 畳み込みを通さない検査と同じ結果
  const own = { emotion: { happy: 1 }, speed: 0.9, numbers: 'model' };
  assert.deepEqual(validateSynthRequest({ text: 'a', zenTts: own }, ctx).options, zen.validateOptions(own));
});

test('共通と固有で同じ項目を両方指定したら 400（値が同じでも）', () => {
  rejects({ speed: 1.1, zenTts: { speed: 1.2 } }, 'speed', 'speed is specified in both speed and zenTts.speed');
  rejects({ speed: 1.1, zenTts: { speed: 1.1 } }, 'speed');
  rejects({ emotionStrength: 1, zenTts: { strength: 1 } }, 'emotionStrength', 'emotionStrength is specified in both emotionStrength and zenTts.strength');
  rejects({ emotion: 'happy', zenTts: { emotion: { happy: 100 } } }, 'emotion');
  rejects({ pitch: 0, zenTts: { pitch: 1 } }, 'pitch');
  // 別の項目なら併用できる
  validateSynthRequest({ text: 'a', speed: 1.1, zenTts: { pitch: 1, change: { to: { sad: 1 } } } }, ctx);
});

test('未知の感情・範囲外・型違いは 400 で field は共通側', () => {
  rejects({ emotion: 'joy' }, 'emotion', 'unknown field emotion.joy');
  rejects({ emotion: { happy: 50, joy: 50 } }, 'emotion');
  rejects({ emotion: { happy: -1 } }, 'emotion');
  rejects({ emotion: { happy: '1' } }, 'emotion');
  rejects({ emotion: 1 }, 'emotion');
  rejects({ emotion: ['happy'] }, 'emotion');
  rejects({ emotion: null }, 'emotion');
  rejects({ speed: SPEED_RANGE.max + 0.01 }, 'speed', `speed must be between ${SPEED_RANGE.min} and ${SPEED_RANGE.max}`);
  rejects({ speed: SPEED_RANGE.min - 0.01 }, 'speed');
  rejects({ speed: '1' }, 'speed', 'speed must be a number');
  rejects({ pitch: PITCH_RANGE.max + 1 }, 'pitch');
  rejects({ pitch: PITCH_RANGE.min - 1 }, 'pitch');
  rejects({ pitch: true }, 'pitch');
  rejects({ emotionStrength: STRENGTH_RANGE.max + 0.1 }, 'emotionStrength');
  rejects({ emotionStrength: -0.1 }, 'emotionStrength');
  rejects({ emotionStrength: null }, 'emotionStrength');
  // zenTts 側で指定したときは今のまま
  rejects({ zenTts: { speed: 2 } }, 'zenTts.speed');
  rejects({ zenTts: { emotion: { joy: 1 } } }, 'zenTts.emotion.joy');
});

test('対応しないエンジンでは 400、標準値は通して何も畳まない', () => {
  rejects({ engine: 'other', speed: 1.2 }, 'speed', 'speed is not supported by engine other');
  rejects({ engine: 'other', pitch: 1 }, 'pitch', 'pitch is not supported by engine other');
  rejects({ engine: 'other', emotionStrength: 1.5 }, 'emotionStrength');
  rejects({ engine: 'other', emotion: 'happy' }, 'emotion', 'emotion is not supported by engine other');
  rejects({ engine: 'other', emotion: 5 }, 'emotion');
  const r = validateSynthRequest({ text: 'a', engine: 'other', emotion: 'neutral', emotionStrength: 1, speed: 1, pitch: 0 }, ctx);
  assert.deepEqual(r.options, {});
  const r2 = validateSynthRequest({ text: 'a', engine: 'other', speed: 1, other: { speed: 1.2 } }, ctx);
  assert.deepEqual(r2.options, { speed: 1.2 });
});

test('速さで変わる 1 文の上限は畳んだ後の値で効く', () => {
  const opts = validateSynthRequest({ text: 'a', speed: 0.5 }, ctx).options;
  assert.equal(zen.sentenceCharLimit(opts), 60);
  assert.equal(zen.sentenceCharLimit(validateSynthRequest({ text: 'a' }, ctx).options), 120);
});

test('/v1/normalize（voiceParams: false）は共通フィールドを受けない', () => {
  for (const f of ['emotion', 'emotionStrength', 'speed', 'pitch']) {
    assert.throws(
      () => validateSynthRequest({ text: 'a', [f]: 1 }, { ...ctx, voiceParams: false }),
      (e: unknown) => e instanceof ApiError && e.status === 400 && e.field === f && e.message === `unknown field ${f}`,
    );
  }
});

test('GET /v1/engines: zen-tts の capabilities', async () => {
  const { dir, cleanup } = await tempDir();
  const server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const config = loadConfig({ TTS_DATA_DIR: join(dir, 'data'), TTS_CACHE_DIR: join(dir, 'cache'), FFMPEG: 'false', TTS_PORT: String(port) }, () => {});
  const app = await createApp(config, {
    engines: deps => {
      const z = new ZenTtsEngine({ registry: deps.registry, settings: deps.settings, poolSize: 1 });
      const o = new FakeEngine('other', 'other');
      return new Map<string, ZenTtsEngine | FakeEngine>([[z.id, z], [o.id, o]]);
    },
    isHostAllowed: h => h === '127.0.0.1',
    protocols: ['http:'],
    isPortAllowed: () => true,
  });
  server.on('request', createHandler(app));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/engines`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { engines: { id: string; capabilities: unknown; options: unknown; emotions: unknown; curves: unknown }[] };
    const z = body.engines.find(e => e.id === 'zen-tts')!;
    assert.deepEqual(z.capabilities, {
      emotions: ['neutral', 'happy', 'sad', 'angry', 'apologetic'],
      emotionMix: true,
      emotionStrength: { min: 0, max: 2, default: 1 },
      speed: { min: 0.5, max: 1.5, default: 1 },
      pitch: { min: -6, max: 12, default: 0 },
    });
    // 今の項目も残す
    assert.ok(Array.isArray(z.options) && Array.isArray(z.emotions) && Array.isArray(z.curves));
    const o = body.engines.find(e => e.id === 'other')!;
    assert.deepEqual(o.capabilities, { emotions: null, emotionMix: null, emotionStrength: null, speed: null, pitch: null });
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    await app.close();
    await cleanup();
  }
});
