/**
 * エンジンの共通インターフェース（docs/design.md「Engine インターフェース」）。
 * 文分割・無音・連結・エンコードは共通層（synthesize.ts）で、エンジンは 1 文を PCM にするだけ。
 */
import { ApiError } from '../errors.ts';
import type { ModelRecord } from '../models/registry.ts';
import type { AccentEntry } from '../text/accents.ts';

export type Credit = { ja: string; en: string; url: string };

export type VoiceInfo = { id: string; name: string; installed: boolean; default: boolean };

/** validateOptions が返す、そのエンジンの固有オプション（キャッシュキーにも入る） */
export type EngineOptions = Record<string, unknown>;

/** POST /v1/synthesize の共通フィールドのうち声に効くもの（docs/api.md）。emotion は比率に揃えたもの（'happy' → { happy: 100 }） */
export type VoiceParams = {
  emotion?: Record<string, unknown>;
  emotionStrength?: unknown;
  speed?: unknown;
  pitch?: unknown;
};
export type VoiceParamName = keyof VoiceParams;

/** mapVoiceParams の結果。共通フィールドごとに、写す先の固有オプションの項目名とその値。返さない項目はそのエンジンが対応しない */
export type MappedVoiceParams = Partial<Record<VoiceParamName, { option: string; value: unknown }>>;

export type ValueRange = { min: number; max: number; default: number };

/** GET /v1/engines の capabilities。対応しない項目は null */
export type VoiceCapabilities = {
  emotions: string[] | null;
  emotionMix: boolean | null;
  emotionStrength: ValueRange | null;
  speed: ValueRange | null;
  pitch: ValueRange | null;
};

export const NO_CAPABILITIES: VoiceCapabilities = { emotions: null, emotionMix: null, emotionStrength: null, speed: null, pitch: null };

export type EngineStatus = {
  id: string;
  /** 読み込み中の声（無ければ null） */
  loaded: string | null;
  kernel: string | null;
  /** loaded・kernel・process は 1 プロセス分（互換のため）。全部は processes */
  process: { pid: number; rssBytes: number | null } | null;
  /** スロットごとの合成プロセス（スロット順。合成プロセスを持たないエンジンは空） */
  processes: { slot: number; voice: string; pid: number; state: 'starting' | 'idle' | 'busy'; rssBytes: number | null }[];
  idleUnloadSec: number;
};

/**
 * 1 回の合成の上限（字数・音素数など）を超えた文。合成プロセスは正常のまま。
 * 共通層（synthesize.ts）は文を割って合成し直し、割り切れなければ 422 unprocessable_text にする
 */
export class SentenceTooLongError extends ApiError {
  constructor(message: string) {
    super(422, 'unprocessable_text', message);
    this.name = 'SentenceTooLongError';
  }
}

export interface Engine {
  id: string;
  name: string;
  version: string;
  sampleRate: number;
  credit: Credit;
  /** モデルファイルの拡張子（'.ztm'） */
  modelExt: string;
  /** リクエストの固有オプションのキー（'zenTts'） */
  optionsKey: string;
  /** GET /v1/engines の options・emotions・curves など（エンジンごとの追加の項目） */
  describe(): Record<string, unknown>;
  /** registry の登録済みモデルから（installed はインストール済みか） */
  voices(): VoiceInfo[];
  /** 範囲外・未知は ApiError 400 */
  validateOptions(raw: unknown): EngineOptions;
  /**
   * 共通フィールド（emotion・emotionStrength・speed・pitch）を固有オプションに写す。値の検査はしない（写した後の validateOptions で検査する）。
   * 省略時はどれにも対応しない
   */
  mapVoiceParams?(p: VoiceParams): MappedVoiceParams;
  /** GET /v1/engines の capabilities。省略時は全部 null */
  capabilities?(): VoiceCapabilities;
  /** 1 文の最大字数の上限（オプションで 1 回の合成の長さが変わるエンジン用。省略時は制限なし） */
  sentenceCharLimit?(opts: EngineOptions): number;
  /**
   * 保存したアクセント辞書の語（文に含まれるものだけ。共通層が選ぶ）を、検査済みの固有オプションに合成して返す（opts は変えない）。
   * 要求で同じ語を指定していればそちらが勝つ。並びは entries に依らず決まる（キャッシュキーにも入る）。省略時は保存した辞書を使わない
   */
  withAccents?(opts: EngineOptions, entries: AccentEntry[]): EngineOptions;
  /** 取得後の検査。読めなければ例外 */
  verifyModel(path: string): Promise<{ voiceId: string }>;
  /**
   * 1 文を合成する（sampleRate のモノラル float32）。1 回の合成の上限を超える文は SentenceTooLongError。slot は待ち行列のスロット（0〜TTS_CONCURRENCY-1）で、
   * 同じ slot には同時に 1 要求しか来ない。合成プロセスを持つエンジンは slot ごとにプロセスを分ける
   */
  synthesize(sentence: string, voice: ModelRecord, opts: EngineOptions, signal: AbortSignal, slot: number): Promise<Float32Array>;
  status(): EngineStatus;
  close(): Promise<void>;
}
