# tts-gateway 内部設計

API の外形は [api.md](api.md)。ここは実装の構成と決めごと。

## 実行環境

- Node.js **26.12.1 以上**（zen-tts の要件）。TypeScript は Node の type stripping で直接実行（ビルド無し）。
  型注釈は erasable なものだけ（`enum`・`namespace`・パラメータプロパティを使わない）。import は `.ts` 拡張子付き。
- 依存は `zen-tts`（`github:zenryokukikai/zen-tts#v1.3.0`）だけ。HTTP は `node:http`、テストは `node --test`。
- 圧縮形式（mp3 / opus / m4a / flac）とリサンプルは `ffmpeg`（`FFMPEG` 環境変数、既定は PATH の `ffmpeg`）。
  `wav` で `sampleRate` がエンジンの値と同じなら ffmpeg を使わない。
  起動時に `ffmpeg -version` を試し、無くても起動は続ける（`/v1/admin/status` の `ffmpeg`、起動ログに 1 行）。
  状態取得・ffmpeg の要る要求のときに、前回から 30 秒以上たっていれば試し直す（同時に 1 本だけ）。
  無いとき・起動に失敗したとき（spawn の同期 throw、ENOENT / ENOTDIR / EACCES、終了コード 127）は ffmpeg の要る要求を 503 `engine_unavailable` にする。

## ディレクトリ

```
src/
  cli.ts              # `serve` / `models fetch [id...]` / `models list`
  config.ts           # 環境変数 → Config（既定値・検証）
  server.ts           # node:http。ルーティング、認証、接続元の許可リスト、静的ファイル（public/）
  mcp.ts              # MCP（POST /mcp）。JSON-RPC の処理とツールの表
  net.ts              # CIDR 判定、複数ホストへの listen（EADDRNOTAVAIL は 5 秒ごとに再試行）
  errors.ts           # ApiError(status, code, message, field?)
  log.ts              # 構造化ログ（LOG_LEVEL・LOG_FORMAT。text / json、1 件 1 行）
  validate.ts         # リクエストの検証（未知フィールドは 400）
  synthesize.ts       # 前処理の前段（NFKC・URL 削除）→ 辞書 → 前処理の後段（記号の規則）→ 文分割 → エンジン → 無音処理・連結 → エンコード
  text/spoken.ts      # 記号の読み替え
  text/readings.ts    # 読み辞書（コンパイル・適用・当たった語・未知語の抽出）
  text/history.ts     # 辞書の変更履歴（dictionary-history.jsonl。追記、新しい 1,000 件まで）
  text/accents.ts     # アクセント辞書（accents.json。保存と管理。合成への適用は synthesize.ts と engines/zen-tts/accents.ts）
  audio/pcm.ts        # trimSilence・無音・音量・連結・WAV 書き出し
  audio/encode.ts     # ffmpeg で各形式へ
  queue.ts            # 同時実行数・待ち行列上限・同一キーの合流
  cache.ts            # ディスクキャッシュ（キー→ファイル + メタ JSON、LRU・TTL）
  settings.ts         # データディレクトリの settings.json（原子的書き込み）
  tokens.ts           # 発行した API トークン（api-tokens.json。ハッシュだけ保存、最終使用時刻は 60 秒ごとに書く）
  models/registry.ts  # models.json（登録モデルと状態）
  models/download.ts  # https 取得、ホスト許可、上限、sha256、.part → rename、進捗
  models/catalog.ts   # catalog/*.json を読む
  engines/types.ts    # Engine インターフェース
  engines/index.ts    # エンジンの登録表
  engines/zen-tts/engine.ts  # Engine 実装（子プロセスの管理、アイドル解放、声の切り替え）
  engines/zen-tts/child.ts   # 子プロセス。ZenTtsNode を読み込み、文を合成して PCM を返す
public/admin/         # 設定画面（素の HTML/CSS/JS、日本語、スマホ幅で使える）
catalog/zen-tts.json  # 公式の 4 声（URL・sha256・名前）
dict/readings.tsv     # 組み込みの読み辞書
deploy/systemd/tts-gateway.service
test/*.test.ts
```

## データの置き場所（リポジトリの外）

| 環境変数 | 既定 | 中身 |
|---|---|---|
| `TTS_DATA_DIR` | `$XDG_DATA_HOME/tts-gateway`（`~/.local/share/tts-gateway`） | `settings.json`、`models.json`、`models/<engine>/<id>.<ext>`、`readings.tsv`（ユーザー辞書）、`api-tokens.json`（発行した API トークン、0600）、`dictionary-history.jsonl`（辞書の変更履歴、0600）、`accents.json`（アクセント辞書、0600） |
| `TTS_CACHE_DIR` | `$XDG_CACHE_HOME/tts-gateway/audio` | 音声キャッシュ |

## Engine インターフェース

```ts
interface Engine {
  id: string;
  name: string;
  version: string;
  sampleRate: number;
  credit: Credit;
  modelExt: string;                    // '.ztm'
  optionsKey: string;                  // リクエストの固有オプションのキー（'zenTts'）
  describe(): Record<string, unknown>; // GET /v1/engines の追加の項目（options・emotions など）
  voices(): VoiceInfo[];               // registry の登録済みモデルから
  validateOptions(raw: unknown): EngineOptions;  // 範囲外・未知は ApiError 400
  mapVoiceParams?(p: VoiceParams): MappedVoiceParams;  // 共通フィールド → 固有オプションの項目と値（返さない項目は非対応）
  capabilities?(): VoiceCapabilities;  // GET /v1/engines の capabilities（共通フィールドの対応と範囲。省略時は全部 null）
  sentenceCharLimit?(opts: EngineOptions): number;  // 1 文の最大字数（省略時は制限なし）
  withAccents?(opts: EngineOptions, entries: AccentEntry[]): EngineOptions;  // 保存したアクセント辞書の語を固有オプションに足す（省略時は使わない）
  verifyModel(path: string): Promise<{ voiceId: string }>;  // 取得後の検査。読めなければ例外
  synthesize(sentence: string, voice: ModelRecord, opts: EngineOptions, signal: AbortSignal, slot: number): Promise<Float32Array>;  // slot: 待ち行列のスロット
  status(): EngineStatus;
  close(): Promise<void>;
}
```

共通フィールド（`emotion`・`emotionStrength`・`speed`・`pitch`）は `validate.ts` で `mapVoiceParams` を通して固有オプションに畳み、
そのあと `validateOptions` で検査する。キャッシュキーは畳んだ後の固有オプションから作るので、共通で指定しても固有で指定しても同じキーになる。
`emotion` の文字列は比率 `{ <名前>: 100 }` に揃えてから渡す。同じ項目を両方で指定したら 400、`mapVoiceParams` が返さない項目は
標準値（`neutral`・`1`・`1`・`0`）以外 400。`/v1/normalize` は共通フィールドを受けない。

将来の VOICEVOX は、VOICEVOX Engine（別プロセスの HTTP）を叩く adapter として `engines/voicevox/` に足す。
固有オプションは `voicevox` キー。モデル管理をしないエンジンは `voices()` を自分で返す。

## ZEN-TTS エンジン

- 合成は `child_process.fork`（`serialization: 'advanced'` で Float32Array を受け渡す）。worker_threads では解放しても RSS が戻らないため。
- 子プロセスは待ち行列のスロット（`TTS_CONCURRENCY` 個）ごとに 1 つで、それぞれ 1 つの声だけ読む。
  そのスロットに別の声が来たら、今の合成が終わってからその子を終了して起動し直す（起動は同時に 1 つずつ）。
- どのスロットにどの要求を流すかは `queue.ts` が決める。スロットは最後に流した声を覚え、空いたら待ち行列から次の順で 1 件取る
  （`TTS_CONCURRENCY=1` は FIFO のまま）:
  1. 先頭の要求が待ち行列に入ってから 15 秒（`PRIORITY_AFTER_MS`）以上たっていれば先頭
  2. 最初に追い越されてから `TTS_AFFINITY_MAX_WAIT_MS`（既定 5000）以上たった最も古い要求（追い越され続けないため）
  3. このスロットの声と同じ声の最も古い要求
  4. 他のスロットが読み込んでいない声の最も古い要求
  5. 先頭
  取った要求より前にあった要求は「追い越された」とし、最初に追い越された時刻を覚える（時刻は `performance.now()`）。
  空きが 2 つあるときは、取る要求の声を読み込んでいるスロットに流す。スロットには `Engine.synthesize` の `slot` で渡す。
- スロットごとに、`idleUnloadSec` 使われなければその子を終了。読み込み中に `stop()` で止めた子の終了は、他のスロットの待ちを失敗させない。子が落ちたら合成中の要求は 503、次の要求で起動し直す。
- 1 文ごとに `speak()`（`speakStream` は使わない。文分割は共通層）。1 文の合成 30 秒、要求全体 `TTS_TIMEOUT_SEC`（既定 60）でタイムアウト。
- 1 回の合成の上限（256 字・512 音素・2048 フレーム）を超えた文（`own tts: … (max …)`）は、子を落とさず `SentenceTooLongError` にする。
  共通層がその文を中央に最も近い読点・空白・中黒（無ければ中央）で半分に割って合成し直し、無音を挟まずにつなぐ（最大 4 段）。
  それでも超えるか 1 文字まで割っても超えるなら 422 `unprocessable_text`。数字の長い並びや `zenTts.accentDict` で読みが長くなった文も同じ。
- `ZenTtsNode.load({ model })`: `modelsPath` は渡さない（G2P はパッケージ同梱）。

## ログ・ヘルスチェック・終了処理

- ログは `log.ts` の `log.debug/info/warn/error(msg, fields)`（`console.*` は CLI の `models` の出力だけ）。debug・info は stdout、warn・error は stderr。
  `LOG_FORMAT=json` は 1 行 1 JSON（Error は `{ name, message, stack }`）、`text` は今までの見た目（時刻・レベルは journald が付ける）。
- 要求ごとに ID を決め（`X-Request-Id` → `Cf-Ray` → UUID）、応答の `X-Request-Id` に付ける。応答が閉じたらアクセスログを 1 行
  （`requestId`・`method`・`path`（クエリを除く）・`status`（応答前に切れたら 0 と `aborted`）・`durationMs`・`remote`・`bytes`）。
  ヘッダ・本文・クエリはログに出さない（トークンを残さない）。ヘルスチェックのパスは `debug`。5xx・未知の例外は `error` で同じ `requestId` を付ける。
  発行した API トークンで認証を通った要求だけ、アクセスログに `tokenId`（公開してよい id）を付ける。
- API トークンの発行は `api token issued`（`tokenId`・`label`・`expiresAt`・`scopes`）、失効・削除は `api token revoked`（`tokenId`・`label`）、掃除は `api tokens purged`（`count`）を info で出す。トークンの値・ハッシュはどのログにも出さない。
- `/healthz`・`/health`・`/health/live` は常に 200。`/health/ready` は終了処理中（`App.shuttingDown`）かデータディレクトリに読み書きできなければ 503。
- `serve` は設定を読んだ直後（`createApp` より前）に SIGINT / SIGTERM を登録する（コンテナの PID 1 では登録前の SIGTERM が無視される）。
  止めるときは `shuttingDown` を立て、待ち受けを閉じ、`app.close()`、終了コード 0。10 秒で終わらなければ終了コード 1。
  `uncaughtException`・`unhandledRejection` は `error` を出して終了コード 1。

## 設定画面（/admin/）

- 1 ページ。上から「状態」「試聴」「モデル」「読み辞書」「設定」「API トークン」「クレジット」。
- モデル: 一覧（状態・サイズ・進捗バー）、カタログから追加（選ぶだけ）、URL で追加（id・名前・URL・sha256 任意）、取り直し、削除。
  ダウンロード中は 1 秒ごとに `GET /v1/admin/models` を見る。
- 試聴: テキスト・声・速さ・高さ・感情・形式 → `/v1/synthesize` → `<audio>` で再生、ダウンロードリンク。`/v1/normalize` の結果（読み・未知語）も出す。未知語は 1 タップで辞書の追加欄に入る。
- `TTS_ADMIN_TOKEN` / `TTS_TOKEN` があるときは画面でトークンを入力し、`localStorage` に保存して `Authorization` に付ける。
- API トークン: ラベルと期限（1 時間 / 24 時間 / 7 日 / 30 日 / 90 日 / 1 年 / 無期限）、「辞書の書き込みを許可」（既定オフ）を選んで発行し、値を 1 回だけ表示する（DOM にだけ置き、localStorage などに入れない）。一覧から失効・削除。`dictionary:write` を持つものに「辞書の書き込み」のバッジ。
  発行したトークンは管理 API（辞書の書き込みを除く）に使えないので、このブラウザのトークンとして使うボタンは付けない。
- 外部 CDN を使わない（全部 public/ に置く）。

## API トークン（tokens.ts）

- 形式は `ttsg_<id 8 桁>_<secret 48 桁>`（hex。secret は 192 bit）。保存するのは `sha256(値全体)`・id・ラベル・時刻・権限（`scopes`）だけ。照合は id で引いて `timingSafeEqual`。
- 認証の順は環境変数のトークン → 発行トークン。発行トークンが通るのは通常の API と、ルート定義に `scope` があり、その権限を持つときの管理ルート（今は `PUT` / `DELETE /v1/admin/dictionary/{surface}` の `dictionary:write` だけ）。ほかの `/v1/admin/*` と、`/v1/admin/` で始まる未定義のパスは 401。
- 権限は `scopes`（`TOKEN_SCOPES` の順に保存）。`scopes` の無いレコード（権限を足す前の版のファイル）は `[]` として読む。ファイルの `version` は 1 のまま。`TTS_TOKEN` が無い構成では発行しない（409）。
- 最終使用時刻はメモリで更新し、60 秒ごとのタイマー（`unref`）と `app.close()` でまとめて書く。書けなければ次回に再試行し、warn は失敗が続く間 1 回だけ。
- 期限切れは期限から 7 日後に消す（読み込み時はメモリだけ、発行時と 60 秒ごとのタイマーではファイルにも）。
- `api-tokens.json` が読めない・形が違うときは起動を止めず空で始め（発行済みは全部 401）、元のファイルを `api-tokens.json.broken` に退避して error を 1 行出す。
- 失効はメモリから先に消す（即時に 401）。ファイルに書けなければ 500 を返すが、メモリでは消えたまま 60 秒ごとに書き直す。書けないまま再起動するとそのトークンは戻る。

## MCP（mcp.ts）

- SDK（`@modelcontextprotocol/sdk`）を使わず自前で書く。依存を `zen-tts` だけに保つため。扱うのは JSON-RPC 1 通 → JSON 1 通だけで、SSE・セッション・サーバーからの要求は無い。
- ステートレス。`initialize` の結果も覚えない（現行の版は要求ごとに `_meta` で版を送るので要らない。旧式も `initialize` なしで受ける）。そのため複数のプロセス・再起動をまたいでも同じに動く。
- 認証・Host / Origin・接続元・本文の上限は server.ts のルートとして通す（MCP 専用の認証は無い）。`/mcp` 自体は通常の API の規則で通す。
- ツールは「名前・説明・inputSchema・annotations・必要な権限・実行関数」の表（`TOOLS`）。権限は `read` と `dictionary:write`。
- 要求が `dictionary:write` を持つかは、server.ts の `adminAccess`（管理ルートの判定。`requireAuth` もこれを呼ぶ）に `dictionary:write` を渡して決め、`handleMcp` に 1 つの値で渡す。
  HTTP の辞書の `PUT` が通る条件と判定を二重に書かないため（片方だけ直して食い違うと、MCP から管理トークン相当の書き換えが漏れる・逆に使えなくなる）。
  `tools/list` は使えるツールだけを返し、権限の無い書き込みツールの `tools/call` は `forbidden` の `isError`（未知のツールの `-32602` とは別）。一覧がトークンで変わるので `cacheScope: "private"`・`ttlMs: 0`。
- ツールの処理は HTTP のハンドラと同じ関数を呼ぶ（`normalize` は `Synthesizer.normalize`、`list_dictionary` は `Dictionary.toJSON`・`accentsJson` を絞る、書き込みは `setReading`・`deleteReading`・`setAccent`・`deleteAccent`、検査は `checkSurface`・`checkReading`・`checkAccentEntry`・`checkNote`）。
- `normalize` の `accents` は、既定のエンジンの `describe().options` に `accentDict` があれば、その `optionsKey`（zen-tts なら `zenTts`）の `accentDict` に写して HTTP と同じ検査に通す。検査エラーの `field` は `accents[…]` に直す。
- `set_accent` はどのエンジンでも通じる共通の項目（語・読み・型・メモ）だけを受け、既存の語のエンジン別の設定（`zenTts`）は残す。エージェントに拍ごとの形状まで書かせないため。

## 辞書の変更履歴（text/history.ts）

- `dictionary-history.jsonl`（0600）に 1 行 1 件の JSON を追記する。成功した `PUT` / `DELETE /v1/admin/dictionary/{surface}` ごとに 1 件（同じ読みの再 `PUT` でも）。`previous` はユーザー辞書の直前の読みで、組み込み辞書の読みは入れない。
- 起動時に 1 回読み、新しい 1,000 件をメモリに持つ。JSON として読めない行・形の違う行は飛ばし、warn を 1 行（飛ばした行数）。ファイルの行数はメモリに持ち、1,000 を超えたら新しい 1,000 件だけを原子的に書き直す。
- 履歴は辞書の変更の記録であって辞書そのものではない（辞書は `readings.tsv`）。なので履歴を書けなくても（ディスクの不具合・権限）辞書の変更は成功させ、warn を 1 行出す。メモリ上の履歴には足すので、設定画面からはその起動の間は見え、次に書き直すときにファイルにも入る。履歴が書けないことで読みの登録まで止まると、本来の用途（読みを直す）が使えなくなるため。
- `actor` は、発行トークンで通った要求ならそのトークンの id とラベル（発行時のもの）、それ以外は `admin`。`via` は HTTP なら `http`、MCP のツールなら `mcp`。`note`・`context` はログに出さない。
- 設定画面の「戻す」は、`previous` があればその読みで `PUT`（`note` に「履歴から戻す」）、無ければ `DELETE`。戻した操作も履歴に残る。

## アクセント辞書（text/accents.ts）

- `accents.json`（0600、`{ "version": 1, "entries": [...] }`）。変更のたびに全体を原子的に書く。読めない・形が違うときは起動を止めず空で始め、`accents.json.broken` に退避して error を 1 行（`api-tokens.json` と同じ）。
- 1 件は、どのエンジンでも意味が通じる共通の 3 項目（語・読み・アクセント型。とメモ）と、エンジン別の `zenTts`（`phrase`・`strength`・`contour`・`pitch`・`length`）に分けて持つ。語・読み・アクセント型は他のエンジンに替えても渡し方を変えれば使えるが、拍ごとの形状などは zen-tts でしか意味が無いため。エンジンが増えたら、そのエンジンのキーを足す。
- `zenTts` の範囲の検査は写さず、zen-tts エンジンの `checkDictEntry`（`zenTts.accentDict` の検査）を呼ぶ。エンジンの範囲が変わっても辞書の検査がずれない。
- 変更は読み辞書と同じ履歴ファイルに `kind: "accent"` で残し、`value`・`previous` に 1 件まるごとを入れる（「戻す」で `zenTts` まで戻せるように）。
- 読み辞書に同じ語があると、そちらが先に当たってアクセント辞書は効かない。自動では消さず、応答と一覧の `shadowedByReading` で知らせる。
- 合成への適用: 共通層（`synthesize.ts` の `applyAccents`）が、前処理と読み辞書を通した後の文に含まれる語だけを選び、エンジンの `withAccents` で固有オプションに足す（zen-tts は `engines/zen-tts/accents.ts` で `accentDict` の後ろに語の順で）。キャッシュキーは足した後のオプションから作る。
  - 全件を渡さないのは、キャッシュキーに辞書全体が入ると、1 語変えるたびにすべての文のキャッシュが外れるため。文に含まれる語だけなら、外れるのはその語を含む文だけで、保存した語を含まない文のキーはこの機能の前と同じ（キーの版 `v` は上げていない）。
  - 選ぶのは要求全体の文で 1 回（文ごとに変えない）。キャッシュキーは要求単位（全文をまとめた 1 つ）なので、文ごとに選んでもキーの安定は変わらない。
  - 要求の `zenTts.accentDict` が同じ語を持てば保存分は渡さない。件数の上限 100 は要求分だけ。
  - `/v1/normalize` の `accentHits` は、要求の `accentDict` の語（`request`）を固有オプションの `accentDict` から読む。MCP の `normalize` は `/v1/normalize` から `accentHits` を除いたもの（`Synthesizer.normalize`）。

## systemd（--user）

`Nice=10` `CPUQuota=150%` `MemoryHigh=600M` `MemoryMax=800M`、`EnvironmentFile=%h/.config/tts-gateway/env`（ホスト・許可 CIDR・トークン。リポジトリに入れない）。
