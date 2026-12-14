/**
 * MCP（Model Context Protocol）の POST /mcp（docs/api.md「MCP」）。Streamable HTTP の JSON 応答だけ（SSE は使わない）。
 *
 * - ステートレス。セッション ID は発行せず、受け取った Mcp-Session-Id は見ない
 * - 現行（2026-07-28）: 要求の params._meta に版がある。MCP-Protocol-Version・Mcp-Method・Mcp-Name ヘッダを本文と突き合わせる
 * - 旧式（2025-11-25・2025-06-18・2025-03-26）: initialize を受ける。initialize を経ていない要求も受ける
 * - 認証・Host / Origin・接続元・本文の上限は server.ts が先に通す。本文・ツールの引数はログに出さない
 */
import type { IncomingHttpHeaders } from 'node:http';
import { VERSION } from './config.ts';
import { ApiError, invalid, notFound } from './errors.ts';
import { log } from './log.ts';
import { accentsJson, actorOf, deleteAccent, deleteReading, readingMap, setAccent, setReading, type App, type ChangeMeta } from './server.ts';
import { checkAccentEntry } from './text/accents.ts';
import { checkNote, HISTORY_KINDS } from './text/history.ts';
import { normalizeSurface, READING_SOURCES, surfaceKey } from './text/readings.ts';
import { checkEnum, checkInt, checkKeys, checkObject, checkReading, checkString, checkSurface, MAX_REQUEST_READINGS } from './validate.ts';

/** 現行の版 */
export const MCP_VERSION = '2026-07-28';
/** initialize で応える旧式の版（新しい順） */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [MCP_VERSION, ...LEGACY_VERSIONS];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

const SERVER_INFO = { name: 'tts-gateway', version: VERSION };
const CAPABILITIES = { tools: {} };
/** server/discover・tools/list のキャッシュの指示。一覧はトークンの権限で変わるので private、TTL は 0 */
const CACHE_HINTS = { ttlMs: 0, cacheScope: 'private' };

// JSON-RPC・MCP のエラーコード
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

// ---- ツール ----

/** ツールに要る権限。要求の権限（server.ts が HTTP の辞書の PUT と同じ判定で決める）で tools/list を出し分け、足りなければ tools/call を断る */
export type ToolPermission = 'read' | 'dictionary:write';

/** ツールの実行に渡す要求の情報 */
type ToolCtx = { app: App; meta: Pick<ChangeMeta, 'actor' | 'via'> };

type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
  permission: ToolPermission;
  /** 検証エラーは ApiError（4xx）で投げる（isError: true の結果になる） */
  run: (ctx: ToolCtx, args: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
/** 登録・上書き・削除（既存の値は置き換わる・消える。同じ引数なら何度呼んでも同じ状態） */
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 100;
const DICTIONARY_KINDS = ['reading', 'accent'] as const;
/** GET /v1/dictionary の source（要求ごとの request は辞書に入らない） */
const DICTIONARY_SOURCES = READING_SOURCES.filter(s => s !== 'request');
/** normalize の accents の上限 */
const MAX_REQUEST_ACCENTS = 100;
/** 固有オプションのうち、アクセント辞書を受ける項目（エンジンの describe().options にあれば受ける） */
const ACCENT_DICT_OPTION = 'accentDict';
const MAX_HISTORY_LIMIT = 200;
const DEFAULT_HISTORY_LIMIT = 20;

/** 照合用の形（NFKC + 大文字小文字を同一視） */
const foldKey = (s: string): string => normalizeSurface(s).toLowerCase();

const required = (args: Record<string, unknown>, key: string): unknown => {
  if (args[key] === undefined) throw invalid(`${key} is required`, key);
  return args[key];
};

/** 語の検査（HTTP の辞書の PUT と同じ checkSurface）。NFKC にした形を返す */
const surfaceArg = (args: Record<string, unknown>): string => checkSurface(checkString(required(args, 'surface'), 'surface'), 'surface');

/** normalize の accents を、既定のエンジンの固有オプション（zen-tts なら zenTts.accentDict）に写す。検査はエンジンの validateOptions に任せる */
const accentOptions = (app: App, raw: unknown): Record<string, unknown> => {
  if (!Array.isArray(raw)) throw invalid('accents must be an array', 'accents');
  if (raw.length > MAX_REQUEST_ACCENTS) throw invalid(`accents must have at most ${MAX_REQUEST_ACCENTS} entries`, 'accents');
  const entries = raw.map((item, i) => {
    const field = `accents[${i}]`;
    const o = checkObject(item, field);
    checkKeys(o, ['surface', 'reading', 'accent'], `${field}.`);
    return o;
  });
  const engine = app.engines.get(app.settings.get().defaultEngine);
  const options = engine?.describe().options;
  if (!engine || !Array.isArray(options) || !options.includes(ACCENT_DICT_OPTION))
    throw invalid(`accents is not supported by engine ${engine?.id ?? app.settings.get().defaultEngine}`, 'accents');
  return { [engine.optionsKey]: { [ACCENT_DICT_OPTION]: entries } };
};

/** POST /v1/normalize と同じ処理。accents の検査エラーの field・message は zenTts.accentDict ではなく accents にする */
const normalizeRaw = (app: App, body: Record<string, unknown>, accentsPath: string | null): Record<string, unknown> => {
  try {
    return app.synth.normalizeWithAccents(body);
  } catch (e) {
    if (accentsPath === null || !(e instanceof ApiError) || e.field === undefined) throw e;
    if (e.field === accentsPath || e.field.startsWith(`${accentsPath}.`) || e.field.startsWith(`${accentsPath}[`))
      throw new ApiError(e.status, e.code, e.message.replaceAll(accentsPath, 'accents'), `accents${e.field.slice(accentsPath.length)}`);
    throw e;
  }
};

const runNormalize = ({ app }: ToolCtx, args: Record<string, unknown>): Record<string, unknown> => {
  checkKeys(args, ['text', 'readings', 'accents', 'dictionary']);
  let readings: Record<string, unknown> | undefined;
  if (args.readings !== undefined) {
    if (!Array.isArray(args.readings)) throw invalid('readings must be an array', 'readings');
    if (args.readings.length > MAX_REQUEST_READINGS) throw invalid(`readings must have at most ${MAX_REQUEST_READINGS} entries`, 'readings');
    readings = Object.fromEntries(
      (args.readings as unknown[]).map((item, i) => {
        const field = `readings[${i}]`;
        const o = checkObject(item, field);
        checkKeys(o, ['surface', 'reading'], `${field}.`);
        if (o.surface === undefined) throw invalid(`${field}.surface is required`, `${field}.surface`);
        if (o.reading === undefined) throw invalid(`${field}.reading is required`, `${field}.reading`);
        return [checkString(o.surface, `${field}.surface`), checkString(o.reading, `${field}.reading`)];
      }),
    );
  }
  const options = args.accents === undefined ? {} : accentOptions(app, args.accents);
  const key = Object.keys(options)[0];
  // POST /v1/normalize と同じ検査・同じ処理（readings は HTTP と同じ { 語: 読み }、accents は固有オプションにして渡す）。応答は項目を選ばずに返す
  return normalizeRaw(app, { text: args.text, dictionary: args.dictionary, readings, ...options }, key === undefined ? null : `${key}.${ACCENT_DICT_OPTION}`);
};

/** 例文を今の辞書で normalize した結果 */
const tryContext = (app: App, context: string): Record<string, unknown> => app.synth.normalizeWithAccents({ text: context });

const runListDictionary = ({ app }: ToolCtx, args: Record<string, unknown>): Record<string, unknown> => {
  checkKeys(args, ['kind', 'query', 'source', 'limit']);
  const kind = checkEnum(required(args, 'kind'), 'kind', DICTIONARY_KINDS);
  const query = args.query === undefined ? '' : foldKey(checkString(args.query, 'query'));
  if (kind === 'accent' && args.source !== undefined) throw invalid('source can only be used with kind reading', 'source');
  const source = args.source === undefined ? undefined : checkEnum(args.source, 'source', DICTIONARY_SOURCES);
  const limit = args.limit === undefined ? DEFAULT_LIST_LIMIT : checkInt(args.limit, 'limit', 1, MAX_LIST_LIMIT);
  const hit = (surface: string, reading: string): boolean => !query || foldKey(surface).includes(query) || foldKey(reading).includes(query);
  if (kind === 'accent') {
    const { version, entries } = accentsJson(app);
    const matched = entries.filter(e => hit(e.surface, e.reading));
    return {
      version,
      total: matched.length,
      entries: matched.slice(0, limit).map(({ zenTts, shadowedByReading, ...e }) => ({ ...e, hasEngineOptions: zenTts !== undefined, shadowedByReading })),
    };
  }
  const { version, entries } = app.dictionary.toJSON();
  const matched = entries.filter(e => (source === undefined || e.source === source) && hit(e.surface, e.reading));
  return { version, total: matched.length, entries: matched.slice(0, limit) };
};

/** 組み込み辞書の同じ語の読み（無ければ null） */
const builtinReading = (app: App, surface: string): string | null => {
  const key = surfaceKey(surface);
  return app.dictionary.builtin.findLast(r => surfaceKey(r.surface) === key)?.reading ?? null;
};

/** note・context を ChangeMeta に足す */
const withNotes = (meta: ToolCtx['meta'], note: string | undefined, context?: string): ChangeMeta => ({
  ...meta, ...(note !== undefined ? { note } : {}), ...(context !== undefined ? { context } : {}),
});

const runSetReading = async ({ app, meta }: ToolCtx, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  checkKeys(args, ['surface', 'reading', 'context', 'note']);
  const surface = surfaceArg(args);
  const reading = checkReading(checkString(required(args, 'reading'), 'reading'), 'reading');
  const context = checkNote(args.context, 'context');
  const note = checkNote(args.note, 'note');
  const before = context === undefined ? undefined : tryContext(app, context).spoken;
  const previous = await setReading(app, surface, reading, withNotes(meta, note, context));
  const after = context === undefined ? undefined : tryContext(app, context).spoken;
  return {
    surface, reading, previous, overridesBuiltin: builtinReading(app, surface) !== null,
    ...(context !== undefined ? { before, after } : {}),
  };
};

const runDeleteReading = async ({ app, meta }: ToolCtx, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  checkKeys(args, ['surface', 'note']);
  const surface = surfaceArg(args);
  const note = checkNote(args.note, 'note');
  const previous = await deleteReading(app, surface, withNotes(meta, note));
  // HTTP の DELETE /v1/admin/dictionary/{surface} と同じエラー
  if (previous === null) throw notFound(`${surface} is not in the user dictionary`);
  return { surface, previous, fallsBackTo: builtinReading(app, surface) };
};

const runSetAccent = async ({ app, meta }: ToolCtx, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  checkKeys(args, ['surface', 'reading', 'accent', 'context', 'note']);
  const surface = surfaceArg(args);
  const context = checkNote(args.context, 'context');
  // 既存の語は、ツールで扱わない zenTts と、省いた note を残す（accent は省けばおまかせ = 消す）
  const existing = app.accents.get(surface);
  const entry = checkAccentEntry({
    surface,
    reading: required(args, 'reading'),
    ...(args.accent !== undefined ? { accent: args.accent } : {}),
    ...(args.note !== undefined ? { note: args.note } : existing?.note !== undefined ? { note: existing.note } : {}),
    ...(existing?.zenTts !== undefined ? { zenTts: existing.zenTts } : {}),
  });
  // 履歴の note はこの呼び出しで渡したものだけ（残した note は書かない）
  const note = args.note === undefined ? undefined : entry.note;
  const previous = await setAccent(app, entry, withNotes(meta, note, context));
  let check: Record<string, unknown> | undefined;
  if (context !== undefined) {
    const n = tryContext(app, context);
    check = { spoken: n.spoken, ...('accentHits' in n ? { accentHits: n.accentHits } : {}) };
  }
  return {
    entry, previous, shadowedByReading: readingMap(app).get(surfaceKey(entry.surface)) ?? null,
    ...(check !== undefined ? { check } : {}),
  };
};

const runDeleteAccent = async ({ app, meta }: ToolCtx, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  checkKeys(args, ['surface', 'note']);
  const surface = surfaceArg(args);
  const note = checkNote(args.note, 'note');
  const previous = await deleteAccent(app, surface, withNotes(meta, note));
  // HTTP の DELETE /v1/admin/accents/{surface} と同じエラー
  if (previous === null) throw notFound(`${surface} is not in the accent dictionary`);
  return { surface: previous.surface, previous };
};

const runListHistory = ({ app }: ToolCtx, args: Record<string, unknown>): Record<string, unknown> => {
  checkKeys(args, ['kind', 'limit']);
  const kind = args.kind === undefined ? undefined : checkEnum(args.kind, 'kind', HISTORY_KINDS);
  const limit = args.limit === undefined ? DEFAULT_HISTORY_LIMIT : checkInt(args.limit, 'limit', 1, MAX_HISTORY_LIMIT);
  // GET /v1/admin/dictionary/history と同じ形（新しい順）
  return { entries: app.history.list(limit, kind) };
};

const SURFACE_SCHEMA = { type: 'string', description: '語（100 字まで。NFKC・大文字小文字を区別しない）' };
const NOTE_SCHEMA = { type: 'string', description: '履歴に残すメモ（直した理由など。200 字まで）' };
const CONTEXT_SCHEMA = { type: 'string', description: 'この語を含む例文（200 字まで）。登録の前後に normalize した結果を返し、履歴にも残す' };
const BOTH_DICTIONARIES =
  '同じ語を読み辞書とアクセント辞書の両方に入れないでください（読み辞書が先に当たります）。登録前に normalize の readings / accents で試せます。';

export const TOOLS: readonly ToolDef[] = [
  {
    name: 'normalize',
    description:
      '合成せずに、前処理と読み辞書を通した後の読み上げ文（spoken・文の分け方・当たった語・辞書に無い英単語）を返します。' +
      '読み上げ前の確認や、辞書に足す語を探すときに使います。readings で登録前の読みを、accents で登録前のアクセントを試せます。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '読み上げる文' },
        readings: {
          type: 'array',
          description: `この要求だけに使う読み（${MAX_REQUEST_READINGS} 件まで）。辞書の語より優先する`,
          maxItems: MAX_REQUEST_READINGS,
          items: {
            type: 'object',
            properties: {
              surface: { type: 'string', description: '語（100 字まで）' },
              reading: { type: 'string', description: '読み（全角カタカナ・長音符・中黒・空白、100 字まで）' },
            },
            required: ['surface', 'reading'],
            additionalProperties: false,
          },
        },
        accents: {
          type: 'array',
          description: `この要求だけに使うアクセント（${MAX_REQUEST_ACCENTS} 件まで）。アクセント辞書を受けるエンジン（zen-tts）だけ`,
          maxItems: MAX_REQUEST_ACCENTS,
          items: {
            type: 'object',
            properties: {
              surface: { type: 'string', description: '語' },
              reading: { type: 'string', description: '読み（カタカナかひらがな）' },
              accent: { type: 'integer', minimum: 0, maximum: 100, description: '何拍目の後で下がるか（0 = 平板、1 = 頭高）。省くとモデル任せ' },
            },
            required: ['surface', 'reading'],
            additionalProperties: false,
          },
        },
        dictionary: { type: 'boolean', description: '読み辞書を通すか（既定 true）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    permission: 'read',
    run: runNormalize,
  },
  {
    name: 'list_dictionary',
    description:
      '読み辞書（組み込みとユーザー追加）かアクセント辞書の語を検索して返します。' +
      'ある語がもう登録されているか、どう読むかを確かめるときに使います。query は語か読みに部分一致します（NFKC・大文字小文字を区別しない）。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...DICTIONARY_KINDS], description: '辞書の種類（reading = 読み辞書、accent = アクセント辞書）' },
        query: { type: 'string', description: '語か読みに部分一致させる文字列' },
        source: { type: 'string', enum: DICTIONARY_SOURCES, description: 'builtin（組み込み）か user（ユーザー追加）に絞る（kind が reading のときだけ）' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, default: DEFAULT_LIST_LIMIT, description: '返す件数の上限' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    permission: 'read',
    run: runListDictionary,
  },
  {
    name: 'set_reading',
    description:
      '読み辞書（ユーザー追加）に語の読みを登録・更新します。カタカナで直せる語（英字の語、略語、固有名詞）向けです。' +
      '語は部分一致で置き換わるので、短い語は送り仮名や前後の語を含めた長い surface にしてください。' +
      BOTH_DICTIONARIES,
    inputSchema: {
      type: 'object',
      properties: {
        surface: SURFACE_SCHEMA,
        reading: { type: 'string', description: '読み（全角カタカナ・長音符・中黒・空白、100 字まで）' },
        context: CONTEXT_SCHEMA,
        note: NOTE_SCHEMA,
      },
      required: ['surface', 'reading'],
      additionalProperties: false,
    },
    annotations: WRITE,
    permission: 'dictionary:write',
    run: runSetReading,
  },
  {
    name: 'delete_reading',
    description:
      '読み辞書（ユーザー追加）から語を消します。組み込み辞書に同じ語があれば、その読みに戻ります（fallsBackTo）。' +
      'ユーザー追加に無い語はエラーです。',
    inputSchema: {
      type: 'object',
      properties: { surface: SURFACE_SCHEMA, note: NOTE_SCHEMA },
      required: ['surface'],
      additionalProperties: false,
    },
    annotations: WRITE,
    permission: 'dictionary:write',
    run: runDeleteReading,
  },
  {
    name: 'set_accent',
    description:
      'アクセント辞書に語の読み（かな）とアクセント型を登録・更新します。漢字の読み分けやアクセントの修正向けです。' +
      'accent は何拍目の後で下がるか（0 = 平板、1 = 頭高）で、省くとモデル任せになります。' +
      BOTH_DICTIONARIES,
    inputSchema: {
      type: 'object',
      properties: {
        surface: SURFACE_SCHEMA,
        reading: { type: 'string', description: '読み（カタカナかひらがな、100 字まで）' },
        accent: { type: 'integer', minimum: 0, maximum: 100, description: '何拍目の後で下がるか（0 = 平板、1 = 頭高）。省くとモデル任せ（登録済みの型も消す）' },
        context: CONTEXT_SCHEMA,
        note: { type: 'string', description: '辞書と履歴に残すメモ（200 字まで）。省くと登録済みのメモを残す' },
      },
      required: ['surface', 'reading'],
      additionalProperties: false,
    },
    annotations: WRITE,
    permission: 'dictionary:write',
    run: runSetAccent,
  },
  {
    name: 'delete_accent',
    description: 'アクセント辞書から語を消します。登録されていない語はエラーです。',
    inputSchema: {
      type: 'object',
      properties: { surface: SURFACE_SCHEMA, note: NOTE_SCHEMA },
      required: ['surface'],
      additionalProperties: false,
    },
    annotations: WRITE,
    permission: 'dictionary:write',
    run: runDeleteAccent,
  },
  {
    name: 'list_dictionary_history',
    description:
      '読み辞書・アクセント辞書の変更履歴を新しい順に返します（誰が・どの経路で・前の値・メモ）。' +
      '変更を戻すには、previous の値で set_reading / set_accent を呼ぶか、前に無かった語なら delete_reading / delete_accent を呼びます。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...HISTORY_KINDS], description: '辞書の種類に絞る（reading か accent）' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_HISTORY_LIMIT, default: DEFAULT_HISTORY_LIMIT, description: '返す件数の上限' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    permission: 'dictionary:write',
    run: runListHistory,
  },
];

const allowed = (tool: ToolDef, access: ToolPermission): boolean => tool.permission === 'read' || access === 'dictionary:write';

const toolsJson = (access: ToolPermission): unknown[] =>
  TOOLS.filter(t => allowed(t, access)).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));

// ---- JSON-RPC ----

/** 応答。body が undefined なら本文なし（202） */
export type McpReply = { status: number; body?: unknown };

type Id = string | number;

class RpcError extends Error {
  readonly status: number;
  readonly code: number;
  readonly data: unknown;

  constructor(status: number, code: number, message: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const errorReply = (id: Id | undefined, e: RpcError): McpReply => ({
  status: e.status,
  body: {
    jsonrpc: '2.0',
    ...(id === undefined ? {} : { id }),
    error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) },
  },
});

const isId = (v: unknown): v is Id => typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v));

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const v = headers[name];
  return Array.isArray(v) ? v.join(', ') : v;
};

/** Mcp-Name の Base64 の形（=?base64?…?=）を戻す */
const decodeHeaderValue = (v: string): string => {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : v;
};

const unsupportedVersion = (requested: string): RpcError =>
  new RpcError(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested });

/** 現行の要求のヘッダを本文と突き合わせる */
const checkHeaders = (headers: IncomingHttpHeaders, method: string, params: Record<string, unknown>): void => {
  const mismatch = (message: string): RpcError => new RpcError(400, HEADER_MISMATCH, `Header mismatch: ${message}`);
  const version = header(headers, 'mcp-protocol-version');
  if (version === undefined) throw mismatch('MCP-Protocol-Version header is missing');
  if (version !== MCP_VERSION) throw mismatch(`MCP-Protocol-Version header value '${version}' does not match body value '${MCP_VERSION}'`);
  const m = header(headers, 'mcp-method');
  if (m === undefined) throw mismatch('Mcp-Method header is missing');
  if (m !== method) throw mismatch('Mcp-Method header value does not match body value');
  if (method === 'tools/call' || method === 'resources/read' || method === 'prompts/get') {
    const name = header(headers, 'mcp-name');
    if (name === undefined) throw mismatch('Mcp-Name header is missing');
    const body = method === 'resources/read' ? params.uri : params.name;
    if (decodeHeaderValue(name) !== body) throw mismatch('Mcp-Name header value does not match body value');
  }
};

/** 書き込みの権限が無い要求で書き込みツールを呼んだとき（isError: true の結果になる） */
const forbidden = (): ApiError => new ApiError(403, 'forbidden', 'this token cannot write the dictionary (dictionary:write is required)');

const callTool = async (app: App, access: ToolPermission, params: Record<string, unknown>, f: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const name = params.name;
  if (typeof name !== 'string') throw new RpcError(200, INVALID_PARAMS, 'params.name must be a string');
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new RpcError(200, INVALID_PARAMS, `Unknown tool: ${name}`);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!isPlainObject(args)) throw new RpcError(200, INVALID_PARAMS, 'params.arguments must be an object');
  try {
    if (!allowed(tool, access)) throw forbidden();
    // actor は HTTP と同じ（発行トークンで通った要求ならそのトークン、ほかは admin）
    const out = await tool.run({ app, meta: { actor: actorOf(app, f.tokenId as string | undefined), via: 'mcp' } }, args);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) {
      const err = e.toJSON();
      return { content: [{ type: 'text', text: e.message }], structuredContent: err, isError: true };
    }
    // 詳細はログにだけ出す（引数は出さない）
    log.error('mcp tool failed', { ...f, tool: name, err: e });
    throw new RpcError(500, INTERNAL_ERROR, 'internal error');
  }
};

/**
 * 本文（読み込み済み）を処理して応答を返す。access は要求の権限（server.ts が HTTP の辞書の PUT と同じ判定で決める）。
 * f はログに付ける要求の情報（発行トークンで通った要求なら tokenId を持つ）
 */
export const handleMcp = async (
  app: App, raw: Buffer, headers: IncomingHttpHeaders, access: ToolPermission, f: Record<string, unknown>,
): Promise<McpReply> => {
  let msg: unknown;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch {
    return errorReply(undefined, new RpcError(400, PARSE_ERROR, 'Parse error'));
  }
  if (Array.isArray(msg)) return errorReply(undefined, new RpcError(400, INVALID_REQUEST, 'Invalid Request: batches are not supported'));
  if (!isPlainObject(msg)) return errorReply(undefined, new RpcError(400, INVALID_REQUEST, 'Invalid Request'));
  const hasId = 'id' in msg;
  const id = isId(msg.id) ? msg.id : undefined;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (hasId && id === undefined) || (msg.params !== undefined && !isPlainObject(msg.params)))
    return errorReply(id, new RpcError(400, INVALID_REQUEST, 'Invalid Request'));
  const method = msg.method;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  // 通知（id なし）は受けて 202
  if (!hasId) return { status: 202 };

  try {
    const meta = isPlainObject(params._meta) ? params._meta : undefined;
    const metaVersion = meta?.[META_VERSION];
    if (metaVersion !== undefined) {
      if (typeof metaVersion !== 'string') throw new RpcError(400, INVALID_PARAMS, `_meta.${META_VERSION} must be a string`);
      if (metaVersion === MCP_VERSION) return { status: 200, body: { jsonrpc: '2.0', id, result: await modern(app, headers, access, method, params, meta!, f) } };
      if (!(LEGACY_VERSIONS as readonly string[]).includes(metaVersion)) throw unsupportedVersion(metaVersion);
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: await legacy(app, headers, access, method, params, f) } };
  } catch (e) {
    if (e instanceof RpcError) return errorReply(id, e);
    log.error('mcp request failed', { ...f, method, err: e });
    return errorReply(id, new RpcError(500, INTERNAL_ERROR, 'internal error'));
  }
};

/** 現行（2026-07-28）。結果に resultType と serverInfo を付ける */
const modern = async (
  app: App, headers: IncomingHttpHeaders, access: ToolPermission, method: string, params: Record<string, unknown>, meta: Record<string, unknown>,
  f: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  checkHeaders(headers, method, params);
  if (!isPlainObject(meta[META_CAPABILITIES])) throw new RpcError(400, INVALID_PARAMS, `_meta.${META_CAPABILITIES} is required`);
  const done = (r: Record<string, unknown>): Record<string, unknown> => ({ resultType: 'complete', ...r, _meta: { [META_SERVER_INFO]: SERVER_INFO } });
  switch (method) {
    case 'server/discover':
      return done({ supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES, ...CACHE_HINTS });
    case 'tools/list':
      return done({ tools: toolsJson(access), ...CACHE_HINTS });
    case 'tools/call':
      return done(await callTool(app, access, params, f));
    default:
      throw new RpcError(404, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
};

/** 旧式（initialize の版）。initialize を経ていない要求も受ける */
const legacy = async (
  app: App, headers: IncomingHttpHeaders, access: ToolPermission, method: string, params: Record<string, unknown>, f: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  // ヘッダが無ければ旧式（2025-03-26 とみなす）。現行の版なら _meta が欠けている
  const version = header(headers, 'mcp-protocol-version');
  if (version === MCP_VERSION) throw new RpcError(400, INVALID_PARAMS, `_meta.${META_VERSION} is required for protocol version ${MCP_VERSION}`);
  if (version !== undefined && !(LEGACY_VERSIONS as readonly string[]).includes(version)) throw unsupportedVersion(version);
  switch (method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      const protocolVersion = (LEGACY_VERSIONS as readonly unknown[]).includes(requested) ? (requested as string) : LEGACY_VERSIONS[0];
      return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: toolsJson(access) };
    case 'tools/call':
      return callTool(app, access, params, f);
    default:
      // 旧仕様は HTTP のステータスを決めていない。JSON-RPC のエラーとして 200 で返す
      throw new RpcError(200, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
};
