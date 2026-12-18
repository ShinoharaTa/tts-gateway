# コンテナイメージでのデプロイ（Docker / Proxmox VE）

tts-gateway をコンテナイメージから Docker、または Proxmox VE の CT（OCI イメージから作る LXC）で動かすための手順です。
systemd で直接動かす方法は [docs/deployment.md](docs/deployment.md)、環境変数の全部は [docs/configuration.md](docs/configuration.md) にあります。

## 1. 概要

| 項目 | 内容 |
|---|---|
| 構成 | イメージ 1 つ、プロセス 1 つ（HTTP サーバー＋合成用の子プロセス。同じコンテナの中） |
| ランタイム | Node.js 26.12.1（TypeScript を直接実行。ビルド工程なし） |
| データベース | **なし** |
| 状態 | `/data` だけ（設定・声のモデル・ユーザー辞書・API トークンをファイルで保存）。`/cache` は音声キャッシュで、消えてもよい |
| 声の重み | イメージに含まない（ZEN-TTS の重みは再配布できない）。起動後に設定画面か管理 API で取得する（1 声 約 28MB） |
| セッション | なし（Cookie を使わない。API トークンを `Authorization: Bearer` で送る） |
| ログ | stdout / stderr に JSON を 1 件 1 行 |

## 2. イメージ名とタグ

```
ghcr.io/shinoharata/tts-gateway:<タグ>
```

- タグは commit の SHA（40 桁）と `latest`。`main` への push のたびに、GitHub Actions（`.github/workflows/ci.yml` の `publish` ジョブ）がテストとコンテナの確認の後にビルドして GHCR に出します。PR では出しません。
- プラットフォームは `linux/amd64` だけです。
- **本番では SHA タグを使ってください。** `latest` は `main` が進むたびに指す先が変わります。
- イメージの中身: `/app` にアプリ（`src`・`catalog`・`dict`・`public`・依存）、ffmpeg、curl、エントリポイント `/app/deploy/docker/entrypoint.sh`。

## 3. 環境変数

**必須は `TTS_TOKEN` です。** イメージは全アドレス（`0.0.0.0`）で待ち受けるので、`TTS_TOKEN` も `TTS_ADMIN_TOKEN` も無いと起動しません（`TTS_ALLOW_NO_TOKEN=1` で外せますが勧めません）。
設定画面での API トークンの発行にも `TTS_TOKEN` が要ります。`change-me` で始まる値は拒否され、16 文字未満は警告が出ます。

秘密の値は `TTS_TOKEN` と `TTS_ADMIN_TOKEN` だけです。ビルド時に必要な変数・秘密の値はありません。

| 変数 | イメージの既定 | 意味 |
|---|---|---|
| `TTS_TOKEN` | （無し） | API トークン。**必須** |
| `TTS_ADMIN_TOKEN` | （無し） | 管理 API（`/v1/admin/*`）専用のトークン。分けると、API を呼ぶ側に管理権限を渡さずに済む |
| `TTS_PORT` | `8710` | 待ち受けるポート |
| `TTS_HOSTS` | `0.0.0.0` | 待ち受けるアドレス。コンテナでは変えない |
| `TTS_ALLOW_ANY_ADDRESS` | `1` | `TTS_HOSTS` に `0.0.0.0` を許す。コンテナでは変えない |
| `TTS_ALLOW_CIDRS` | ループバック＋プライベートアドレス（`127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`） | 接続を許す範囲。外は切断 |
| `TTS_ALLOWED_HOSTS` | （無し） | `Host` ヘッダに許すホスト名・IP（カンマ区切り、ポートは問わない）。`127.0.0.1:<port>`・`localhost:<port>` 以外で叩くなら必要（無いと 421） |
| `TTS_DATA_DIR` | `/data` | 永続データの場所 |
| `TTS_CACHE_DIR` | `/cache` | 音声キャッシュの場所 |
| `TTS_UID`・`TTS_GID` | `1000`・`1000` | root で起動されたとき、エントリポイントが落とす先の uid / gid。`/data`・`/cache` の所有者もこれに整える。**エントリポイントだけが読む**（アプリは読まない）。0 と数字以外は起動時エラー |
| `TTS_CONCURRENCY` | `1` | 合成の同時実行数（1〜2）。2 にするならメモリを 1GB 以上に |
| `TTS_QUEUE_MAX`・`TTS_MAX_CHARS`・`TTS_TIMEOUT_SEC`・`TTS_MAX_CONNECTIONS`・`TTS_AFFINITY_MAX_WAIT_MS` | アプリの既定 | 待ち行列・文字数・タイムアウト・同時接続などの調整用 |
| `TTS_MODEL_HOSTS` | アプリの既定 | 声の重みを取得してよいホスト |
| `TTS_MODEL_MAX_MB`・`TTS_MODEL_TIMEOUT_SEC` | アプリの既定 | 声の重みの大きさ・取得時間の上限 |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `LOG_FORMAT` | `json` | `json` / `text` |
| `SERVICE_NAME` | `tts-gateway` | ログの `service` |
| `APP_ENV` | （無し） | ログの `env` に入る実行環境の名前 |
| `FFMPEG` | `ffmpeg` | ffmpeg のパス（イメージに入っているので変えない） |
| `NODE_ENV` | `production` | 変えない |

アプリの既定値と細かい規則は [docs/configuration.md](docs/configuration.md) を見てください。

### 接続先

- DB や他のサービスへの接続はありません。
- 外への接続は声の重みの取得だけです。取得元は設定画面 / 管理 API で URL を指定して追加でき、取得を許すホストは `TTS_MODEL_HOSTS` で変えられます。
- ホスト名を固定した接続先はありません（公式の声は、カタログ `catalog/zen-tts.json` に書いた URL から取得します）。
- Webhook・定期実行・外部 API はありません。

## 4. `/data` の中身

| パス | 中身 | 失うと |
|---|---|---|
| `settings.json` | 設定画面で変えた設定 | 既定値に戻る |
| `models.json` | 登録した声の一覧 | 声を登録し直す |
| `models/<engine>/<id>.ztm` | 声の重み | 声を取り直す（再取得できる） |
| `readings.tsv` | ユーザーの読み辞書 | 登録した読みが消える |
| `dictionary-history.jsonl` | 読み辞書の変更履歴（新しい 1,000 件、権限 0600） | 履歴と設定画面の「戻す」が使えなくなるだけ。辞書は残る |
| `accents.json` | アクセント辞書（権限 0600） | 登録した読み分け・アクセントが消える |
| `api-tokens.json` | 発行した API トークンのハッシュ・ラベル・期限（権限 0600） | 発行済みのトークンが全部使えなくなり、発行し直す |

- `/cache` は合成済み音声のキャッシュで、永続化は要りません（Proxmox VE の CT では rootfs に載ります。CT を作り直すと消えるだけです）。上限は設定画面の `cacheMaxMB`（既定 500MB）。
- 書き込みは一時ファイルに書いてから rename します。
- **1 つの `/data` を複数のコンテナで同時に使わないでください**（動かすのは 1 台だけ）。
- バックアップは `/data` を tar で固めるだけです（`models/` は取り直せるので、それ以外だけでも足ります）。復旧は同じ場所に戻して再起動します。
- Proxmox VE のバックアップ（vzdump）に `/data` を含めるには、マウントポイントの `backup` を有効にします（rootfs 以外のマウントポイントの既定値は実機で確かめてください。`pct config <vmid>` の `mp0` に `backup=1` があるか）。
- `/data` に **root で**ファイルを置くと（`pct enter` / `docker exec` からの展開や `models fetch`）、root の所有のまま残ります。エントリポイントが確かめるのは `/data` 自体の所有者だけなので、`/health/ready` は 200 のまま、そのファイルへの書き込みだけが失敗します。置いた後に `chown -R 1000:1000 /data` をしてください。

### 所有者と権限

- イメージの `/data`・`/cache` は所有者 uid 1000（`node`）・gid 0、権限 0775 です（gid 0 でも書ける）。
- コンテナが **root で起動された**とき（Proxmox VE の CT、`--user` を付けない `docker run`）は、エントリポイントが `/data`・`/cache` の所有者を確かめ、`TTS_UID:TTS_GID`（既定 1000:1000）でなければ `chown -R` してから、`setpriv` でその uid / gid に落として node を起動します。
  所有者を変えられなかったときは stderr に 1 行出して起動を続け、`/health/ready` が 503（`data directory is not writable`）を返します。
- `docker run --user <uid>:0` のように **非 root で起動された**ときは、何もせずそのまま起動します。新しい名前付きボリュームはイメージの `/data`（gid 0 で書ける）を引き継ぐので書けます。bind mount なら、その uid で書けるようにしてください。
- root のまま node を動かす設定はできません（`TTS_UID=0`・`TTS_GID=0` は起動時エラー）。

## 5. 待ち受けポート

`0.0.0.0:8710`（`TTS_PORT` で変更）。HTTP だけで、TLS は扱いません（必要ならリバースプロキシで終端する）。

## 6. ヘルスチェック

| パス | 意味 |
|---|---|
| `/health/live` | プロセスが応答できる（待ち受け開始後は常に 200） |
| `/health/ready` | 要求を受けられる。終了処理中・`/data` に書けないときは 503 `{"status":"unavailable","reason":"..."}` |
| `/health` | 死活確認（`{"status":"ok","version":"..."}`） |
| `/healthz` | 以前からある死活確認（`/health` と同じ。互換のため残している） |

- どれも認証は要りません。声が 1 つも入っていなくても ready は 200 です（最初の起動の直後に声を入れるため）。
- **Docker**: イメージに `HEALTHCHECK`（`/health/ready` を 30 秒ごと）が入っています。
- **Proxmox VE**: イメージの `HEALTHCHECK` は使われません。ホストから

  ```sh
  pct exec <vmid> -- curl -fsS http://127.0.0.1:<TTS_PORT>/health/ready
  ```

  で確かめるか、外の監視から `/health/ready` を叩きます。外から叩くときは、使う IP / 名前を `TTS_ALLOWED_HOSTS` に入れてください（無いと 421。[Host ヘッダと接続元の制限](#host-ヘッダと接続元の制限)）。

## 7. DB マイグレーション

- DB は使っていません。実行するマイグレーションのコマンドはありません（`DATABASE_URL` も使いません）。
- `/data` のファイルは起動時に読みます。形式の版はファイルの中に持っています（`api-tokens.json`・`accents.json` の `version`）。
- これまでの版の間で形式は互換です。版を上げる変更が入るときは、そのリリースの説明と本書に手順を書きます。
- 更新の前に `/data` のバックアップを取ることを勧めます。
- API トークンの機能より前の版に戻すと `api-tokens.json` は無視され、発行済みのトークンは 401 になります（ファイルは残る）。

## 8. Docker で動かす

```sh
# TTS_TOKEN はホストの環境変数に入れておき、値をコマンドに書かない
docker volume create tts-gateway-data
docker run -d --name tts-gateway --restart unless-stopped \
  -p 127.0.0.1:8710:8710 \
  -v tts-gateway-data:/data \
  -e TTS_TOKEN \
  ghcr.io/shinoharata/tts-gateway:<SHA>

curl -fsS http://127.0.0.1:8710/health/ready
docker logs -f tts-gateway
docker stop tts-gateway        # SIGTERM で終了（終了コード 0、10 秒以内）
```

- ソースからビルドするなら `docker build -t tts-gateway .`。
- node が PID 1 です（エントリポイントは `exec` で node に置き換わる。pm2・systemd は使わない）。
- Docker Compose は要りません（サービスが 1 つで、付随するサービスが無いため）。
- ホストのディレクトリを `/data` に bind mount するときも、root で起動すればエントリポイントが所有者を uid 1000 に変えます。

## 9. Proxmox VE で動かす（CT）

### 前提

- Proxmox VE 9.1 以降（OCI イメージから CT を作れる）。9.2 以降を勧めます（イメージの `User` を尊重する、`/dev/shm` の tmpfs が付く）。
- OCI イメージから作るアプリケーションコンテナは、Proxmox VE では **technology preview** です。
- Proxmox VE は registry の認証に対応していません。GHCR のパッケージを public にしておきます（[11](#11-ghcr-のパッケージを-public-にする)）。

Proxmox VE はイメージの設定を次のように CT に写します（Dockerfile のどこが効くか）。

| イメージ | CT |
|---|---|
| `Entrypoint`＋`Cmd` | CT の起動コマンド（init は挟まらない） |
| `Env` | CT の環境変数（作成時に写るだけ。あとから CT の Options で変える） |
| `User`・`WorkingDir`・`StopSignal` | 起動ユーザー・作業ディレクトリ・停止シグナル（このイメージは root で起動し、SIGTERM で止まる） |
| `Volumes` | rootfs の中にディレクトリを作るだけ（このイメージは宣言していない） |
| `Healthcheck`・`ExposedPorts`・`Labels` | 使われない |

### 取得と作成

1. UI の「Pull from OCI registry」で、`ghcr.io/shinoharata/tts-gateway` と SHA タグを指定して取得する（手動でアップロードしてもよい）。
2. 取得したイメージから CT を作る（ウィザードか `pct create`）。
   - **unprivileged** にする。
   - アーキテクチャは `linux/amd64`。
   - rootfs は 4GB 以上を勧めます（音声キャッシュの上限 500MB と、声の重みの取得中の一時ファイルなどの分）。
   - **`/data` にマウントポイント（`mp0`）を付ける。** 声の重み（1 声 約 28MB）が入るので、余裕を見た大きさに。
   - メモリは 1GB 程度を目安に（[リソース](#リソース)）。
3. **環境変数を入れる。** 作成後に CT の Options で編集します（作成ウィザードでは入れられないことがあります）。
   イメージの `ENV` が初期値として写っているので、足すのは主に次です。
   - `TTS_TOKEN`（必ず）、必要なら `TTS_ADMIN_TOKEN`。
   - `TTS_ALLOWED_HOSTS`（CT を叩く IP / 名前。下の注意）。
   - `TTS_ALLOW_CIDRS`（下の注意）、`APP_ENV`。

   - **イメージ由来の変数（`PATH`・`TTS_HOSTS`・`TTS_DATA_DIR`・`TTS_CACHE_DIR` など）を消さずに、足してください。**
     CT の環境変数は全体で 1 つの設定値で、`pct set <vmid> --env ...` は**全部を置き換えます**（コマンドラインからは複数の変数を渡せません）。CLI では入れず、UI で既存の変数を残して足します。
   - イメージ由来の変数が消えると、保存先が `/data` ではなく rootfs の中になり、待ち受けが 127.0.0.1 だけになります。**CT の中からのヘルスチェックは 200 のままなので気づけません。** その状態で CT を作り直すと、声・辞書・トークンを失います。足した後に、下の「最初に確かめること」の 2 を必ず行ってください。
   - 環境変数は CT の設定（`/etc/pve/lxc/<vmid>.conf`）に平文で入り、`pct config <vmid>` の出力にも出ます。トークンを入れた後は、出力を貼り付けたり共有したりしないでください。
   - unprivileged の CT では、`TTS_UID`・`TTS_GID` は 65535 以下にします（CT に割り当てられる uid の範囲）。
4. **ネットワーク**: ネットワークの設定はホスト側で行われます（host-managed が自動で有効になる）。アドレスは自動では付かないので、作成時に決めます。
   - IPv4 は **DHCP か静的 IP を明示して選ぶ**（未設定だとアドレスが付きません）。`TTS_ALLOWED_HOSTS` に CT の IP を入れるので、静的 IP か、DHCP サーバーでの予約を勧めます。
   - IPv6 で **SLAAC は選ばない**（host-managed では使えず、CT の起動に失敗します）。このアプリは IPv4（`0.0.0.0`）だけで待ち受けます。
5. **`/data` の所有者**: 新しく作ったストレージのマウントポイントは CT 内の root の所有になります（一般的な挙動。実機では未確認）。エントリポイントが起動のたびに確かめて uid 1000 に変えるので、手で直す必要はありません。
   - **ホストのディレクトリを bind mount する場合**、unprivileged の CT では CT 内の root がホストの uid 100000（既定）なので、CT の中からは所有者を変えられません。ホスト側で `101000:101000`（CT 内の 1000 に当たる）に chown してください。
6. CT を起動し、下の「最初に確かめること」を順に行う。

### 最初に確かめること

実機では未確認の点があるので（[14](#14-未解決の課題)）、最初の CT では次を順に確かめてください。

1. 起動の前に、CT の設定を見る（トークンを入れた後は値が出るので注意）。

   ```sh
   pct config <vmid>
   ```

   - `entrypoint` がエントリポイントと `node /app/src/cli.ts serve` になっている。
   - `env` に `PATH`・`TTS_HOSTS`・`TTS_DATA_DIR` が残っている。
   - `mp0` が `mp=/data`、`unprivileged: 1`、`net0` にアドレスの指定がある。
2. 起動して、プロセスと環境変数（名前だけ）を見る。

   ```sh
   pct start <vmid> --debug
   pct status <vmid>
   # PID 1 が uid 1000 の node であること
   pct exec <vmid> -- sh -c 'grep -E "^(Uid|Gid):" /proc/1/status; tr "\0" " " </proc/1/cmdline; echo'
   # 環境変数の名前（値は出さない）。TTS_DATA_DIR・TTS_HOSTS・TTS_TOKEN があること
   pct exec <vmid> -- sh -c 'tr "\0" "\n" </proc/1/environ | cut -d= -f1'
   ```
3. ディレクトリの所有者と、名前解決を見る。

   ```sh
   pct exec <vmid> -- stat -c '%u:%g %a %n' /data /cache /tmp
   pct exec <vmid> -- cat /etc/resolv.conf
   ```
4. ヘルスチェック。CT の中からと、LAN から（`TTS_ALLOWED_HOSTS` に入れる前は 421、入れた後は 200）。

   ```sh
   pct exec <vmid> -- curl -fsS http://127.0.0.1:8710/health/ready
   curl -i http://<CT の IP>:8710/health
   ```
5. 声を 1 つ追加して（下の「最初の起動の後」）、wav と mp3 で合成する。そのあと **`/data` に書かれていること**を確かめる。

   ```sh
   pct exec <vmid> -- ls /data          # models/・models.json がある
   ```
6. 止めて起動し直し、声と辞書が残っていることを確かめる。

   ```sh
   time pct shutdown <vmid>             # 10 秒程度で止まる
   pct start <vmid>
   ```

### 落ちたとき

- node が CT の PID 1 なので、**プロセスが終わると CT ごと止まります**。`TTS_TOKEN` の入れ忘れ（起動を拒否する）や、未捕捉の例外でも同じです。CT の側に、自動で起動し直す仕組みは確認できていません。外からのヘルスチェック（[6](#6-ヘルスチェック)）で監視し、止まっていたら `pct start` してください。ホストの起動時に上げるには CT の「Start at boot」を有効にします。
- 起動しない理由は `pct start <vmid> --debug` の出力で調べます。アプリの標準出力がそこに出るか、ほかにどこに残るか（`journalctl -u pve-container@<vmid>`、`pct console <vmid>`）は未確認です。

### Host ヘッダと接続元の制限

- `Host` ヘッダで許されるのは `127.0.0.1:<port>`・`localhost:<port>` と `TTS_ALLOWED_HOSTS` だけです。
  **CT を IP:ポートや DNS 名で叩くなら、その IP / 名前を `TTS_ALLOWED_HOSTS` に入れてください**（入れないと 421）。ポートは問いません。
- CT では接続元のアドレスが直接見えます。イメージの既定の `TTS_ALLOW_CIDRS` はプライベートアドレス全部を許すので、自分の LAN に絞ることを勧めます。
  Tailscale の tailnet（`100.64.0.0/10`）は既定に入っていません。tailnet から直接つなぐなら足してください。
- どの経路でも `TTS_TOKEN` は必須のままにしてください。

### 最初の起動の後（声の追加）

`/data` が空の状態では声がありません。最初に一度だけ行います（Docker でも同じ）。

- 画面から: `http://<アドレス>:8710/admin/`（またはリバースプロキシの公開名）を開き、トークンを入力して「モデル」でカタログから声を追加する。
- API から:

  ```sh
  curl -fsS -X POST http://<アドレス>:8710/v1/admin/models \
    -H "Authorization: Bearer $TTS_ADMIN_TOKEN" -H 'Content-Type: application/json' \
    -d '{"engine":"zen-tts","catalog":"marine"}'
  ```

  本文の形は [docs/api.md](docs/api.md) の「POST /v1/admin/models」を見てください。

### リソース

| 構成 | メモリの目安 |
|---|---|
| `TTS_CONCURRENCY=1` | 本体 約 100MB ＋ 合成プロセス 約 280MB。上限 800MB〜1GB |
| `TTS_CONCURRENCY=2` | 合計 約 660MB。上限 1GB 以上 |

合成は CPU を 1 コア使い切ります。ほかと同居させるなら CPU を 1.5 コア程度に制限することを勧めます。
数値は Intel N100 で systemd から動かしたときの実測で、コンテナでは未計測です。

## 10. 更新とロールバック（Proxmox VE）

CT のイメージは入れ替えられません。新しいイメージで CT を作り直し、データのマウントポイントを付け替えます（Proxmox VE の文書にこの手順はありません）。

1. 新しい SHA タグのイメージを取得する。
2. 新しい CT を作る。**新しい CT には `mp0` を付けない**（`/data` のマウントポイントは 5 で旧 CT から移す）。旧 CT と同じノードに作る。
3. 環境変数を入れ直す（CT の設定はイメージから毎回作られるので、旧 CT の値は引き継がれない。入れ方の注意は [9](#9-proxmox-ve-で動かすct)）。
4. 旧 CT を止める: `pct shutdown <旧 vmid>`（SIGTERM。アプリは 10 秒以内に終わる。`pct shutdown` の既定の待ちは 60 秒）。
5. データを移す。

   ```sh
   pct move-volume <旧 vmid> mp0 --target-vmid <新 vmid> --target-volume mp0
   pct config <旧 vmid>     # mp0 が無くなっている
   pct config <新 vmid>     # mp0 が mp=/data で付いている
   ```

   前提: 新旧の CT が同じノードにある、旧 CT が止まっている、`mp0` を含むスナップショットが旧 CT に無い、旧 CT に protection が付いていない、新 CT の `mp0` が空いている。
6. 新 CT を起動し、ヘルスチェックで確かめる。合成も 1 回試し、声と辞書が見えることを確かめる。
7. 問題が無ければ旧 CT を消す。**消す前に、`pct config <旧 vmid>` に `mp0` が残っていないことをもう一度確かめる**（残ったまま消すと `/data` も消えます）。

- **ロールバック**は、前の SHA タグで同じ手順を行います（`/data` の形式はこれまでの版の間で互換。[7](#7-db-マイグレーション)）。
- 新旧の CT で同じ `/data` を同時に使わないでください（4 で止めてから 5 で移す）。

Docker では、新しいタグでコンテナを作り直し、同じボリュームを付けるだけです（`docker stop` → `docker rm` → `docker run`）。戻すときは前のタグで同じことをします。

## 11. GHCR のパッケージを public にする

Proxmox VE は registry の認証ができないので、パッケージを public にします。最初の push の後に 1 回だけ行います。

1. GitHub の **Packages** から `tts-gateway` を開く。
2. **Package settings** → **Change visibility** → **Public**。

リポジトリとの紐付けはイメージの OCI ラベルで行われます。

## 12. ログ

stdout（`debug`・`info`）と stderr（`warn`・`error`）に JSON を 1 件 1 行で出します。アプリから外へは送りません（ログ収集の仕組みに任せる）。

```json
{"time":"2026-01-01T00:00:00.000Z","level":"info","service":"tts-gateway","env":"production","msg":"request","requestId":"…","method":"POST","path":"/v1/synthesize","status":200,"durationMs":412,"remote":"192.0.2.10","bytes":48213}
```

- 共通の項目: `time`（UTC）、`level`、`service`（`SERVICE_NAME`）、`env`（`APP_ENV`。空なら無し）、`msg`。
- アクセスログは 1 要求 1 行（`msg: "request"`）。ヘルスチェックのアクセスは `debug` なので既定では出ません。
- エラーは `err.stack` にスタックトレースが入ります。
- **リクエスト ID**: `X-Request-Id` があればその値、無ければ `Cf-Ray`、どちらも無ければ生成します。応答の `X-Request-Id` とログの `requestId` で、要求とエラーを突き合わせられます。
- ヘッダ・本文・クエリ文字列はログに出しません（トークンと読み上げる文章を残さないため）。
- 合成用の子プロセス（ZEN-TTS）が直接書いた出力は JSON になりません（通常は何も出しません）。
- エントリポイントは正常時には何も出しません（`/data` の所有者を変えられなかったときと、`TTS_UID`・`TTS_GID` が不正なときだけ stderr に 1 行。JSON ではない）。
- Proxmox VE のアプリケーションコンテナで、標準出力がどこに残るかは未確認です。

## 13. リバースプロキシ / Cloudflare Access

| 観点 | 状況 |
|---|---|
| リバースプロキシ経由 | 動く。プロキシが付ける `Host`（公開名）を `TTS_ALLOWED_HOSTS` に入れる（無いと 421） |
| HTTPS | アプリは TLS もリダイレクトもしない。リバースプロキシや Cloudflare に任せる。絶対 URL を作らないので `X-Forwarded-Proto` は不要 |
| Cookie・セッション | 使っていない。設定画面はトークンをブラウザの `localStorage` に保存する |
| WebSocket・SSE | 使っていない（設定画面は 1 秒ごとのポーリング） |
| MCP（`POST /mcp`） | 普通の POST と JSON 応答だけ（SSE・セッション・GET の常時接続を使わない）なので、リバースプロキシに追加の設定は要らない。Host・Origin・トークンの規則はほかの API と同じ |
| Webhook・外部からの呼び出し | なし |
| 応答時間 | 合成は最長 `TTS_TIMEOUT_SEC`（既定 60 秒）。Cloudflare の上限（100 秒）に収まる |
| CSRF 対策 | `Origin` のホスト名が `TTS_ALLOWED_HOSTS` に無い書き込みは 403。公開名を入れてあれば設定画面は動く |

- リバースプロキシの後ろでは、接続元は常にプロキシになります。`TTS_ALLOW_CIDRS` にプロキシのアドレスが入っていることを確かめてください。
- **二重の認証になります。** Cloudflare Access（Google ログイン）を通ったあと、設定画面でも API トークンの入力が必要です。
  アプリは Cloudflare のユーザー情報を使いません。`Cf-Access-Jwt-Assertion` の検証もしていません（ヘッダの有無を認証の根拠にしていない）。
  トークン入力を省きたい場合は、Access の JWT の署名を検証して管理者として扱う実装が要ります（未解決の課題）。
- **API クライアント（ほかのプロジェクト）は Google ログインを通れません。** 次のどれかにします。
  LAN や Tailscale の中から使うだけなら 1 か 2 で足り、Cloudflare を通す必要はありません。
  1. **LAN 内からリバースプロキシへ直接**: 内部の DNS（または hosts）で公開名をリバースプロキシに向け、`http(s)://<公開名>/` を呼ぶ。Cloudflare を通らないので Access の対象外。
  2. **CT / コンテナを直接**: `http://<アドレスか名前>:8710` を呼ぶ（そのアドレスか名前を `TTS_ALLOWED_HOSTS` に足す）。Docker なら、同じネットワークのコンテナからコンテナ名で呼べる。
  3. **Cloudflare Access のサービストークン**（外から呼ぶ必要があるとき）: Access のポリシーに Service Auth を足し、クライアントは `CF-Access-Client-Id` / `CF-Access-Client-Secret` と `Authorization: Bearer <TTS_TOKEN>` を送る。
- どの経路でも `TTS_TOKEN` は必須のままにしてください。LAN の中から来る要求は Cloudflare Access を通っていません。

## 運用・調査

本番ホストの管理者権限（Docker ソケット・Proxmox VE の root）は日常の調査には使いません。接続先と認証情報は環境変数で持ち、リポジトリに入れません。

| 用途 | 手段 | 環境変数の例 |
|---|---|---|
| 死活 | `curl -fsS "$TTS_PROD_URL/health/ready"`（Access を通る経路ではサービストークンが要る） | `TTS_PROD_URL`、`CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` |
| 状態 | `GET /v1/admin/status`（声・合成プロセス・ffmpeg・キャッシュ） | `TTS_PROD_ADMIN_TOKEN` |
| ログ | ログ収集の仕組みの検索（Loki なら HTTP API） | `LOKI_URL`（＋必要なら認証） |
| コード更新 | GitHub の PR → `main` へのマージでイメージが出る。CT は [10](#10-更新とロールバックproxmox-ve) の手順で入れ替える | — |

```sh
# Loki の場合: 直近 1 時間のエラー（ラベル名はログ転送の設定に合わせる）
curl -G -s "$LOKI_URL/loki/api/v1/query_range" \
  --data-urlencode 'query={service="tts-gateway"} | json | level="error"' \
  --data-urlencode "start=$(date -d '1 hour ago' +%s)000000000" | jq '.data.result[].values[][1]'

# リクエスト ID で 1 件の要求を追う
#   {service="tts-gateway"} | json | requestId="<X-Request-Id の値>"
```

- DB が無いので SQL での調査はありません。データの確認は管理 API（読むだけの `GET`）で行います。
- Bot や端末には、設定画面の「API トークン」で発行した期限つきの値を渡します（通常の API だけに使え、失効できる）。
  読み辞書の追加・削除もさせたいときは、発行時に「辞書の書き込みを許可」を付けます（ほかの管理 API には使えません）。
- 読むだけのトークンと変更できるトークンを分けたいときは、通常の API に `TTS_TOKEN`、管理 API に `TTS_ADMIN_TOKEN` を使い分けます。
  管理 API の中には読み取り専用の権限がありません（未解決の課題）。

## systemd からの移行

systemd で動かしている現行（[docs/deployment.md](docs/deployment.md)）は止めずに並行で動かし、利用側の接続先を移してから止めます。

1. コンテナ / CT を作って起動する（[8](#8-docker-で動かす)・[9](#9-proxmox-ve-で動かすct)）。`/health/ready` が 200 になることを確かめる。
2. データを移す。どちらかを選ぶ。
   - **入れ直す**（データが少ないとき）: 設定画面で声を追加し、ユーザー辞書と設定を登録し直す。
     現行の内容は `GET /v1/dictionary`（`source` が `user` のもの）と `GET /v1/admin/settings` で確認できる。
   - **コピーする**: 現行のデータディレクトリ（既定 `~/.local/share/tts-gateway`）を tar で固めて、コンテナ / CT を止めた状態で新しい `/data` に展開する。
     パスはデータディレクトリからの相対で持っているので、そのまま使える。展開した後の所有者は uid 1000 にしておく（bind mount の注意は [9](#9-proxmox-ve-で動かすct)）。

     ```sh
     # 現行サーバーで（読むだけ）
     tar -C ~/.local/share/tts-gateway -czf tts-gateway-data.tgz .
     # Docker の場合（コンテナを止めた状態で）
     docker run --rm -v tts-gateway-data:/data -v "$PWD":/in:ro busybox \
       sh -c 'tar -C /data -xzf /in/tts-gateway-data.tgz && chown -R 1000:1000 /data'
     # Proxmox VE の場合（CT を止めた状態で、ホストから。CT の中に tar は要らない）
     pct mount <vmid>                                   # rootfs とマウントポイントを /var/lib/lxc/<vmid>/rootfs に付ける
     tar -C /var/lib/lxc/<vmid>/rootfs/data -xzf tts-gateway-data.tgz
     chown -R 101000:101000 /var/lib/lxc/<vmid>/rootfs/data   # unprivileged の CT 内の 1000:1000（既定の対応）
     pct unmount <vmid>
     ```

     Proxmox VE の手順は実機では未確認です。展開した後、`pct exec <vmid> -- stat -c '%u:%g' /data/models.json` が `1000:1000` になることを確かめてください。
3. 新しい環境で合成を試す（`POST /v1/synthesize` を wav と mp3 で）。
4. 利用側のプロジェクトの接続先とトークンを新しい環境に変える。
5. 現行サーバーのログで、要求が来なくなったことを確かめる。
6. 現行を止める: `systemctl --user disable --now tts-gateway`。データディレクトリと unit は、しばらく消さずに残す。

切り替えを取り消すときは、利用側の接続先を現行に戻し、止めていたら `systemctl --user enable --now tts-gateway` で起動します。
現行のデータは手順 2 で読んだだけなので、切り替え前のまま残っています（切り替え後に新しい環境で足した辞書・設定は現行には無い）。

## 14. 未解決の課題

- Proxmox VE の OCI イメージからのアプリケーションコンテナは technology preview です。
- Proxmox VE のアプリケーションコンテナで、標準出力（ログ）がどこに残るかは未確認です。
- Proxmox VE の実機での起動と合成は未確認です。新しいマウントポイントの初期の所有者（CT 内の root になるか）も実機では未確認です。
- unprivileged の CT の中で、エントリポイントの `chown` と `setpriv`（補助グループの消去）が通るかは実機では未確認です（CI は Docker で確かめている）。
- 「Pull from OCI registry」が GHCR のこのイメージ（Docker 形式の manifest）を受け付けるかは実機では未確認です。
- プロセスが落ちたときに CT を自動で起動し直す方法、マウントポイントの `backup` の既定値、CT の設定のバックアップに環境変数（トークン）が含まれるかは未確認です。
- このリポジトリの開発サーバーには Docker が無く、イメージのビルドとコンテナでの動作は GitHub Actions（`.github/workflows/ci.yml`）で確かめています。CI は重みを取得しないので、**コンテナ内での実際の合成は最初のデプロイで確かめる必要があります**（メモリ・速度の実測も）。
- Cloudflare Access の JWT 検証は実装していません（トークンの二重入力が残る）。
- 管理 API に読み取り専用の権限がありません。
- 動かすのは 1 台だけです（データがファイルのため）。
- ログのラベル（`service` など）はログ転送側の設定で決まります。上の検索例はその設定に合わせて直してください。
