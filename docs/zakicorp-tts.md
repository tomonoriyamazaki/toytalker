# ZakiCorp TTS（クローンボイス, β版）: 現在の状態と入口

ローカルPC（RTX 5090）でQwen3-TTSベースのクローンボイスAPIサーバーを稼働させ、Cloudflare Tunnelで `https://tts.zakicorp.com` として公開し、Lambdaから使っている。この文書は「今どの版がどの構成で動いていて、何がどこにあるか」の入口。手順は [起動・復旧](tts-boot-recovery.md)、設計と計測は [バッチエンジン](qwen3-tts-batch-engine-2026-09-12.md)、経緯は [調査の経緯](qwen3-tts-current-status.md)。状態が変わったらこの文書を上書きする。

## 現在の状態（2026-09-13時点）

- **本番はバッチ推論エンジン第2版**（2026-09-13 12:06反映）。`tts-models/faster-qwen3-tts/api_server_batch.py` + `batch_engine.py`。要求ごとに独立したKV行を持つ。本番は `scripts/.env` の `TTS_BATCH_CLASSES=1,2,4,8,16` で同時16件構成（VRAM約11GiB、他のGPU用途と同居するため。2026-09-13夜に32件構成・約19GiBから変更）、`TTS_CONTEXT_FRAMES=12` で波形復号の左文脈12フレーム（同日19:02反映。聴取で25と区別なし、32件時の復号が約半分）。17件目以降は待ち行列。32件構成へ戻すには `.env` の行を消して再起動。元の `api_server.py` は無変更で残す。
- 切替は `tools/tts-service/switch-api.ps1 -ApiScript <script> [-PublicUrl <url>]` を昇格実行（`.local/tts-service/config.json` の `api_script`/`public_url` を設定し監視タスク再起動、APIは約40秒停止）。復旧は `-ApiScript api_server.py`。公開URLは固定なのでLambdaの再設定は不要。
- ユーザー確認済み（2026-09-13）: アプリでの会話、Cloudflare経由と合言葉遮断後の会話、クローンボイス登録、PC再起動後の自動復帰。未確認: 長文分割境界の聞こえ方。
- 単独要求の元実装は `StaticCache` が1つで同時要求が互いのKV文脈を上書きする構造があった（言葉の繰り返し・抜けの原因）。バッチ版で解消。
- 単価 `zakicorp#tts` は暫定（$0.000025/文字、Cartesiaの半額、2026-09-13登録）。正式な単価は未決定。
- `supervisor.py` から Lambda の `ZAKICORP_TTS_URL` 照合を外した（2026-10-28決定。公開URLが固定になった今は比べる意味が無く、CLI の SSO 化（2026-10-25）で非対話タスクからは期限切れのたびに `exit 255` で失敗していた。ngrok 予備経路の書き込みは残す）。`.local/tts-service/` へ反映済み（2026-10-28 21:34、`switch-api.ps1 -ApiScript api_server_batch.py` を昇格実行。API停止約35秒、公開 `/health` 復帰確認）。
- **待ち行列の見える化**（2026-11-01、ロードマップ5）: 内側の `/health`（127.0.0.1 から呼んだときだけ）の `engine` に、`queue_length`（いま待っている要求数）と `max_wait_ms`（直近5分の最長の待ち時間。投入から受け入れまで）、`wait_max_ms`（起動からの最長）が出る。監視タスクは15秒ごとの確認で、待ちが1件以上か待ち時間が1秒以上なら `supervisor.log` に `TTS queue: ...` の WARNING を出す（5分に1回まで。閾値は `config.json` の `queue_warn` / `wait_warn_ms`）。公開側の `/health` は `status` だけのまま。2026-11-01 22:35 に `switch-api.ps1` で反映（API停止約30秒、内側 `/health` に新しい項目が出ることと、公開側の `/health` を確認）。`batch_engine.py` の変更前の控えは `batch_engine.py.bak-20261101`。
- 待ちが常態化したら `.env` の `TTS_BATCH_CLASSES` を `1,2,4,8,16,32` に戻す（VRAM約19GB）。48件構成は未実装・未計測で、見込みは [バッチエンジンの文書](qwen3-tts-batch-engine-2026-09-12.md) 第3版。
- 主の声（ZakiCorp を含む）が失敗するか1文に3秒を超えたときのずんだもんへの切り替えは [TTSフォールバック](tts-fallback-and-notifications.md)。

## 2つ目のエンジン: VoxCPM2（2026-12-02 に RnD へ反映。アプリの配布は未）

ZakiCorp の裏のエンジンを Qwen3-TTS と VoxCPM2（OpenBMB、2B、Apache-2.0）の2つにする。既存の声は Qwen のまま動かし、新しく登録する声で VoxCPM2 を選べるようにする（Qwen の `.pt` は VoxCPM2 で読めないので、差し替えではなく並べる）。

- **状態**: サーバー・Lambda・監視・アプリのコードは書いてある（ブランチ `zakicorp-vox` と `tts-models/voxcpm2/`）。確かめたのはローカルだけ（8001番でテスト用の鍵を使い、登録・生成・同時3件・削除。生成した音声を音声認識にかけて文章どおり）。**2026-12-02 に監視タスクへの登録、cloudflared の `/vox/` の設定、Lambda 6本の deploy まで済ませた**。公開側の `/vox/health`（合言葉なしは 403）と、設定 Lambda での登録（約9秒）→ 読み上げ Lambda（約2.3秒、音声認識にかけて文章どおり）→ 削除を確認した。Qwen と並べたときの VRAM は合計約16GiB（画面まわりを含む）。直したプライバシーポリシーも同日にサイトへ公開した。**アプリの実機確認（V2 での登録と会話、3つ並びのボタンの見た目）と TestFlight への配布はまだ**。残りは [ロードマップ](roadmap.md) の 53。
- **所在**: `C:\Users\exodj\projects\tts-models\voxcpm2\`（`api_server.py`、専用の `.venv`（Python 3.10、torch 2.11+cu128、voxcpm 2.0.3、triton-windows、faster-whisper）、計測用の `bench.py`、通しの確認用の `test_api.py`）。重みは Hugging Face の既定キャッシュ（`~/.cache/huggingface/hub/models--openbmb--VoxCPM2`）。**`triton-windows` が無いと `torch.compile` が効かず、生成が約3.5倍遅くなる**（RTF 0.83 → 0.23）。
- **公開の形**: ホストは同じ `tts.zakicorp.com`。パスが `/vox/` で始まる要求を cloudflared が 8001番へ回す（それ以外は今までどおり 8000番の Qwen）。合言葉の WAF ルールと API キーは Qwen と共通。`ZAKICORP_TTS_URL` は増やさない。
- **API**（`/vox` 以下。形は Qwen 版と同じ）: `GET /vox/health`、`POST /vox/v1/tts/stream`（PCM16・モノラル・**24kHz**。モデルの出力は 48kHz で、サーバーが半分に落として返す。ESP32 が 24kHz 前提のため）、`POST /vox/v1/speakers/register`（`prompt_text` を足せる）、`DELETE /vox/v1/speakers/{name}`、`GET /vox/v1/speakers`。
- **声の決まり**: `toytalker-voices` の行は `provider=ZakiCorp`、`engine=voxcpm2`、`voice_id={owner_id}_vox_{時刻}`、**`vendor_id=vox:{voice_id}`**。Lambda は `vendor_id` の先頭が `vox:` なら `/vox` へ頼む（`backend/shared/tts-pcm.mjs` の `zakicorpTarget`。本文2本・相槌・読み上げで共通）。原価の行は Qwen と同じ `zakicorp#tts`。
- **声のデータ**: VoxCPM2 のクローンは学習ではなく、毎回の生成に「手本の録音とその書き起こし」を渡す方式。サーバーは登録のときに録音を VAE の特徴量へ変えて `speakers/<名前>.pt`（特徴量と書き起こし）に保存し、録音のファイルはその場で消す。S3 には置かない（PC のディスクが壊れたら録り直し）。**この特徴量は元の録音に近い音へ戻せる**ので、Qwen の話者埋め込みより録音に近い。アプリの同意の文は V2 だけ「録音そのものは残しません」と書かない形にしてある。**この形で出すと決めた（2026-12-02）**。プライバシーポリシー（`web/site/privacy.html`）の「声の登録」に V2 の説明を足して公開した。
- **書き起こし**: アプリは録音のとき画面の例文（`CV_GUIDE_SENTENCE`）を `prompt_text` で送る。サーバーは録音を faster-whisper（medium、CPU）で聞き取り、例文と8割以上合っていれば例文を、違えば聞き取った文を書き起こしに使う。書き起こしが録音とずれると読みが崩れる（計測で確認）。
- **計測（2026-12-02、RTX 5090、Qwen を動かしたまま、1件ずつ）**: 最初の音まで約70ms、RTF 0.23（10ステップ）/ 0.33（25ステップ）、VRAM 約6.5GiB、起動は約30秒（初回のコンパイルは約90秒）。同時3件を投げると順番待ちになり、3件目の最初の音は約1.7秒後。
- **制約**: (1) **1件ずつ処理する**（Qwen のようなバッチ処理は無い）。重なると後の要求が待ち、1文に3秒を超えればずんだもんへ切り替わる。(2) 日本語の読みは Qwen より崩れやすい。ひらがなだけの短い文で、数文に1回どこかが崩れた（書き起こし付き・10ステップが一番ましだった。既定はこの設定で、`VOX_STEPS` で変えられる）。(3) Qwen と同時に要求が来たときの速度は未計測。(4) VRAM は Qwen 4件構成（約6GiB）と合わせて約12.5GiB。同じ GPU で動画生成（ComfyUI、約19GiB）を動かすと 32GiB に収まらない。**VoxCPM2 は常駐させると決めた（2026-12-02）**ので、動画生成に使える VRAM はその分減る。
- **聞いた結果（2026-12-02）**: 手本の音声だけを渡す方式は「Qwen より悪い」、書き起こしも渡す方式は「かなり良くなった」。

## 公開経路（2026-09-13にCloudflare Tunnelへ切替）

- 公開URLは固定の **`https://tts.zakicorp.com`**。Cloudflare Tunnel `toytalker-tts`（ID `8bc0e7f0-…`、locally-managed）を Windowsサービス `cloudflared`（自動起動）が張る。東京拠点、無料プラン、転送量課金なし。
- `zakicorp.com` のDNSはRoute 53からCloudflare（無料）へ移行済み。`toytalk.zakicorp.com`（S3+CloudFrontのサイト）とACM検証用CNAMEもCloudflare側に置いた（どちらもDNS only）。登録先も Cloudflare（Cloudflare Registrar。2026-11-28 にお名前.com から移管、期限 2028-10-01、自動更新）。Route 53 のホストゾーンは `zakicorp.com`・`zackey.xyz` とも削除済み。
- 監視タスクは `config.json` の `public_url` にこのURLを持ち、`/health` を確認する。Lambda 6本の `ZAKICORP_TTS_URL` の正本は `infra/config/stages.ts` の `zakicorpTtsUrl`（CDKがdeployのたびに配る）で、監視タスクは Lambda に触らない（照合は2026-10-28に外した）。URLを変えるときは両方を直す。Cloudflareは `Python-urllib` のUser-Agentを403で弾くため、監視は `toytalker-supervisor/1.0` を名乗る。
- 拠点での遮断: WAFカスタムルール `tts-edge-key-required` が `X-Zakicorp-Edge-Key` ヘッダー（Lambda側はSSM `/toytalker/zakicorp-edge-key`、サーバー側 `.env` にも同値）の無い要求を403で落とす。期限なし。公開側 `/health` は `status` のみ、話者登録名は英数字と `-_` に限定。詳細と鍵の入れ替え手順は [起動・復旧](tts-boot-recovery.md) の「公開経路」節。
- ngrokは2026-09-13 18:02に撤去（`public_url` 設定中は監視タスクが起動しない。`switch-api.ps1 -PublicUrl ''` で復活）。`cloudflared service install` は `--config` を保存しないので `tools/tts-service/cloudflared-service-fix.ps1` でImagePathに明示する。

## 起動・監視

- タスクスケジューラ `TTS-AutoStart` がOS起動30秒後に非対話実行（S4U、通常権限、ログオン不要）。APIサーバー（と `public_url` 未設定時はngrok）を監視し、終了後に再起動。`public_url` が設定されていればLambdaには触らず、無ければngrokのURLを6本へ書き込む（次の `cdk deploy` で戻る）。
- 実装・登録: `tools/tts-service/supervisor.py` / `install.ps1`。実際の配置は `.local/tts-service/`（Git対象外）、ログは `.local/tts-service/logs/`。再適用は保守時間にタスクを停止してから登録する。
- 元のTTSリポジトリの `setup-tasks.ps1` を実行するとログオン起動に戻る。手順は [起動・復旧](tts-boot-recovery.md)。
- Windows更新は自動更新を受け入れ、アクティブ時間07:00〜翌01:00。[設定記録](windows-update-restart-control.md)。

`ZAKICORP_TTS_URL` を持つLambda（`public_url` 未設定のngrok経路では、URL変更のたびに監視タスクが書き込む）:

1. `toytalk-stream-handler-lambda`（app TTS）
2. `toytalk-api-stream-for-esp32-lambda`（ESP32 TTS）
3. `toytalker-backchannel-for-app-lambda`（app 相槌）
4. `toytalker-backchannel-for-esp32-lambda`（ESP32 相槌）
5. `toytalker-tts-only-lambda`（app 読み上げ）
6. `toytalker-device-setting-lambda`（クローンボイス登録 `/v1/speakers/register`。2026-09-13まで同期対象から漏れていた）

## S3 / DynamoDB / 認証

- APIキー `ZAKICORP_API_KEY` は `C:\Users\exodj\projects\tts-models\faster-qwen3-tts\scripts\.env`（サーバー側）とSSM `/toytalker/zakicorp-api-key`（Lambda側）にある。リポジトリには書かない。
- S3バケット `toytalker-tts-speakers` — speaker embedding (.pt) のバックアップ
- `toytalker-voices` のZakiCorpエントリ: provider=ZakiCorp, voice_id=zakicorp-{name}, vendor_id={name}

## 調査メモ

- [バッチエンジンの実装と検証](qwen3-tts-batch-engine-2026-09-12.md) — 現行本番版。最初に読む。設計の根拠になった事前計測（見込み計測・CUDAトレース・改善候補比較）もここ
- [調査の経緯](qwen3-tts-current-status.md) — 元実装の問題発見から本番反映までの時系列、元実装の分析と却下した案
- [元実装の1〜32件測定](qwen3-tts-capacity-2026-09-12.md) — バッチ版の改善幅の比較対象
- [計測方法と用語の定義](qwen3-tts-concurrency-test-plan.md) — TTFA・生成倍率・模擬再生枯渇の定義。未実施の試験一覧
- [起動・復旧](tts-boot-recovery.md) — 監視タスク、公開経路、合言葉、API版の切替、手動復旧、ngrokへの戻し方
