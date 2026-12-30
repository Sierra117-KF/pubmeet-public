# PubMeet

> [!TIP]
> **PubMeet を使ってみたい方へ（一般利用者向け）**
>
> 配布用 Google スプレッドシートのコピーから、ご自身の Google アカウントでアプリをデプロイして使い始めるまでの手順は **[導入手順書（SETUP.md）](SETUP.md)** にまとめています。プログラミングの知識は不要です。

PubMeet（パブミート）は、Google スプレッドシートをデータベースとして利用する、医学研究者向けの PubMed 論文検索・管理ウェブアプリ（Google Apps Script / V8）です。

このリポジトリ（`pubmeet-public`）は、次の 2 つの目的で公開しています。

1. GNU AGPL v3.0 に基づく **PubMeet のソースコード公開**
2. 稼働中の PubMeet が裏で参照する設定ファイル（`gemini-models.json`・`pubmeet-version.json`）の配信

---

## 主な機能

- **AI による検索式の作成・調整・自動修正**：調べたい内容の短い文章（推奨）やキーワード（日本語・英語）から Gemini API が PICO などの主要概念を読み取って中核検索式を作成し、機械フィルタ（発行年・論文タイプ・全文フリー）をサーバー側で結合して件数・警告を事前確認できます。手編集や「Geminiで絞る」「Geminiで広げる」「指示を反映」での調整、警告・0 件時の自動修正に対応。混雑・利用上限・一時エラー時は別の Gemini モデルへ自動で切り替えて処理を続けます。
- **チャット AI の回答・自作検索式の取り込み**：「チャットAIで作成」から指示文をコピーし、ChatGPT・Claude.ai・Gemini App などの回答を貼り付けると検索式だけを抽出して件数を確認できます（自作の検索式も可）。0 件・警告・上限超過時には修正依頼用の指示文もコピーできます。Gemini API キーは不要です。
- **段階実行による論文取得と安全な保存**：検索結果（最大 500 件）を 50 件ずつ段階取得し、確定工程でのみ一時保管シート（`PubMed_Output`）を更新します。取得後はキーワード・研究デザイン・撤回状態などで即座に絞り込み、手動チェックした論文だけをデータベースシートへ保存できます（撤回済み論文の誤保存防止ガード付き）。
- **検索履歴・新着確認・関連論文探索**：論文の取得まで進んだ検索の条件・検索式を自動記録し、条件の復元、「この日以降の新着を確認」による新着チェック、履歴からの再取得ができます。論文詳細画面からは類似論文・被引用論文・参考文献をたどれます。
- **データベース管理**：1 シート最大 1,000 件（250 件ずつの分割読み込み）。検索・並べ替え、撤回情報の最新化、他シートへのコピー／移動・削除、シートの作成・コピー・名前変更・削除に対応しています。
- **アブストラクトの日本語訳**：Google Apps Script 組み込みの `LanguageApp` を使い、検索結果・データベース内の英語アブストラクトを一括翻訳（12 件ずつ）または詳細画面で 1 件ずつ翻訳できます。英語原文はそのまま保持し、訳は拡張列（`PM_AbstractJa`）に保存します（検索結果で翻訳した内容も保存時に引き継がれます）。
- **引用エクスポートと表ダウンロード**：RIS / BibTeX / Vancouver 形式の引用出力と、Excel（`.xlsx`）/ CSV（`.csv`）形式でのダウンロードに対応しています。
- **非ブロッキング UI**：重い処理は排他ジョブとして画面右下の進捗カードで進行・中断でき、実行中も別ページの閲覧が可能です。完了通知を押すと結果画面へ移動できます。

画面操作の詳細は、アプリ内のサイドメニュー「**マニュアル**」を参照してください。

---

## アーキテクチャと技術仕様

### 実行環境と設計方針

- **ランタイム**：Google Apps Script（V8）コンテナバインドスクリプト（`SpreadsheetApp.getActiveSpreadsheet()` 前提）。
- **フロントエンド**：`HtmlService` で配信する素の HTML / CSS / JavaScript（フレームワーク・バンドラ・ES Modules なし）。サーバー通信は `google.script.run` をラップした `window.callServer()` / `window.callServerInChunks()` に統一しています。テンプレート（`<? ?>`）を評価するのは `html_index.html` と `manual_index.html` のみで、起動時データは `getInitialAppState()` の結果を HTML に埋め込んで渡します。
- **フラット配置と単一グローバルスコープ**：GAS 上ではフォルダ階層と拡張子がなくなり、すべてのサーバー側 `.gs` ファイルが単一のグローバルスコープを共有します。ファイル名は接頭辞（`js_` / `html_` / `manual_`）を付けて `app/` 全体で一意とし、サーバー側ファイル間の循環依存を排しています。フロントエンドの各 JS ファイルは IIFE でスコープを閉じ、共有状態は `window.PubMeetState` に集約しています。
- **権限の最小化（`@OnlyCurrentDoc`）**：`app/js/js_routing.js` に `/** @OnlyCurrentDoc */` を宣言し、アクセス範囲を「バインド先スプレッドシートの操作」と「外部サービスへの接続」の 2 権限のみに限定しています。`DriveApp` や `SpreadsheetApp.openById()` 等は使用しません。

```mermaid
graph TB
    User(["利用者ブラウザ"])

    subgraph FE["フロントエンド (app/html/, app/manual/)"]
        Shell["html_index / manual_index"]
        JSMods["html_js_lib_* · html_js_state · html_js_main · html_js_jobs<br/>html_js_paper_modal · html_js_search_* · html_js_database* · html_js_settings"]
    end

    subgraph BE["バックエンド (app/js/) — GAS (V8)"]
        Routing["js_routing<br/>doGet / include (@OnlyCurrentDoc)"]
        Search["js_search_*<br/>検索式合成・段階取得・一時保管"]
        ApiGemini["js_api_gemini<br/>通信・フォールバック"]
        ApiNCBI["js_api_ncbi<br/>E-utilities・XML解析"]
        Db["js_db*<br/>DB操作・翻訳・書誌補完・履歴"]
        Sett["js_settings<br/>設定・初期状態"]
        Cat["js_gemini_catalog · js_app_version<br/>カタログ・更新通知同期"]
    end

    subgraph Ext["外部サービス"]
        Gemini["Gemini API"]
        NCBI["NCBI E-utilities"]
        LangApp["Google LanguageApp"]
        GH["GitHub Raw (pubmeet-public)<br/>gemini-models.json / pubmeet-version.json"]
    end

    subgraph Store["バインド先 Google スプレッドシート"]
        Sheets[("PubMed_Output / Search_History<br/>Database_Template / ユーザーDB")]
    end

    User -- "初回表示 (doGet)" --> Routing
    Routing --> Sett
    Routing -- "HTML 配信" --> Shell
    User --> Shell
    Shell <--> JSMods
    JSMods -- "google.script.run" --> Search
    JSMods -- "google.script.run" --> Db
    JSMods -- "google.script.run" --> Sett
    JSMods -- "google.script.run" --> Cat
    Search --> ApiGemini
    Search --> ApiNCBI
    ApiGemini --> Gemini
    ApiNCBI --> NCBI
    Db --> ApiNCBI
    Db --> LangApp
    Cat --> GH
    Search --> Sheets
    Db <--> Sheets
    Sett <--> Sheets
```

### スプレッドシート構成

シート名・列定義は `app/js/js_config.js` に集約しています。テキストセルへの書き込みはすべて数式化防御（先頭が `=` / `+` / `-` / `@` の場合に `'` を前置）を通しています。

| シート | 役割 | 列構成 |
| --- | --- | --- |
| `PubMed_Output` | 検索結果の一時保管（確定工程で自動作成・更新） | 基本 9 列（`A:I`）＋必要時拡張 4 列（`J:M`）、最大 500 件 |
| `Search_History` | 検索・保存イベントの追記型ログ（初回取得時に自動作成） | 24 列（`SearchID` で検索と保存を紐付け） |
| `Database_Template` | 新規 DB シート作成時のテンプレート（任意。無ければ見出しのみ生成） | 基本 10 列（`A:J`） |
| ユーザー DB シート | 論文の保存先（1 シート最大 1,000 件） | 基本 10 列（`A:J`）＋後方互換な拡張 4 列（`K:N`） |

- **後方互換な拡張 4 列（`EXTRA_COLUMNS`）**：ユーザー独自列との衝突を避けるため `PM_` 接頭辞を付与しています（`PM_PubTypes`, `PM_RetractionStatus`, `PM_RetractionCheckedAt`, `PM_AbstractJa`）。書き込みが必要なときに不足分だけを末尾へ自動追加します。

### 外部 API・設定保存・キー運用

| サービス | API キー | 仕様・運用上のポイント |
| --- | --- | --- |
| **Gemini API** | 任意／**推奨** | [Google AI Studio](https://aistudio.google.com/welcome) で取得。`x-goog-api-key` ヘッダーで送信し、`generationConfig.thinkingConfig.thinkingLevel` で思考の深さを指定。503 / 5xx / 429 / 404 / 応答不備時は同一モデルで粘らず別モデルへ自動フォールバック（失敗モデルは `CacheService` で一定時間冷却）。未設定でも「チャットAIで作成」は利用可能。 |
| **NCBI E-utilities** | 任意／**強く推奨**（無料） | [NCBI アカウントページ](https://account.ncbi.nlm.nih.gov/) で取得。未設定時は GAS の共有サーバー（共有 IP）から送られるため他利用者と合算されて毎秒 3 件上限（HTTP 429）に達しやすい。設定するとキー単位で毎秒 10 件まで安定動作。連続呼び出しは 350ms 以上間隔を確保。 |
| **Google `LanguageApp`** | 不要 | アブストラクトの英→日翻訳（Gemini は不使用）。個人アカウント目安 5,000 回/日のクォータあり。 |
| **GitHub（本リポジトリ）** | 不要（読取のみ） | `gemini-models.json`・`pubmeet-version.json` をバックグラウンド取得（TTL 6 時間、失敗時 30 分抑止）。 |

- **永続保存（`PropertiesService.getScriptProperties()`）**：API キー（`Gemini_API_KEY`, `NCBI_API_KEY`）、モデル設定、軽量メタ `LAST_SEARCH_META`、取得済みカタログ・バージョンキャッシュを保存します。API キーは UI へ返さず、ログ出力時も伏せ字化します。
- **一時状態（`CacheService.getScriptCache()`）**：Gemini モデル別の冷却状態およびリモート JSON 同期失敗時の再取得抑止を保持します。

### 動作環境

- **推奨環境**：パソコンの Google Chrome（最新版）
- **未確認**：iPhone・iPad・Mac の Safari、Android の Chrome など（クリップボード API の制約によりコピー／貼り付けボタンが動作しない場合は手動で操作してください）。

---

## 導入・構築方法

### 配布用スプレッドシートをコピーして使う場合（一般利用者向け・推奨）

**配布用スプレッドシート**：[コピーを作成する](https://docs.google.com/spreadsheets/d/17enrqYOMMxVw2O5JifEJ6_AHc5wdDKt2FN6DmtRkR34/copy)（Google アカウントへのログインが必要です）

**[導入手順書（SETUP.md）](SETUP.md)** の手順に沿って、配布用スプレッドシートのコピー → Apps Script のデプロイ・権限承認 → 発行 URL のブックマークを行ってください。

### このリポジトリのソースコードから自分で構築する場合（エンジニア向け）

1. 新しい Google スプレッドシートを作成し、「**拡張機能 → Apps Script**」を開きます。
2. `app/` 以下のソースファイルをすべてプロジェクトへ配置します。
   - 対象：`app/js/*.js`（GAS エディタ上では `.gs` として扱われます）、`app/html/*.html`、`app/manual/*.html`、`app/appsscript.json`
   - **フォルダ階層を持たないフラット構成**とし、拡張子を除いたファイル名（例：`js_db`, `html_css_base`, `manual_index`）がプロジェクト内で一意になるようにしてください。
   - **ブラウザの GAS エディタで配置する場合**：各ファイルを作成して貼り付け、左メニューの「**プロジェクトの設定**」で「`appsscript.json` マニフェスト ファイルをエディタで表示する」を有効にして `app/appsscript.json` の内容を反映します。
   - **[`clasp`](https://github.com/google/clasp) を使う場合**：事前に [Apps Script のユーザー設定](https://script.google.com/home/usersettings) で Google Apps Script API を有効化し、`clasp login` でログインしたうえで、対象プロジェクトの `scriptId` と `rootDir` を指定した `.clasp.json` を用意します。`app/js/`・`app/html/`・`app/manual/` と `app/appsscript.json` を 1 つのディレクトリにフラット展開し（`.js` のまま push できるため `.gs` へのリネームは不要です）、`clasp push --force` を実行します。なお、`clasp push` は送り先プロジェクトのファイル全体を置き換えるため、必ず新しく作成した空のスプレッドシートのプロジェクトに対して実行してください。
3. GAS エディタ右上の「**デプロイ → 新しいデプロイ**」から種類に「**ウェブアプリ**」を選び、デプロイします（既定設定：実行ユーザー「**自分**」、アクセスできるユーザー「**自分のみ**」）。
4. 初回デプロイ時のアクセス承認画面で権限を許可します。
   - **重要**：権限選択画面（ブラウザ環境により英語・日本語のどちらで表示される場合もあります）では、表示される **2 つのチェックボックス（「このアプリケーションがインストールされているスプレッドシートの表示と管理」／「外部サービスへの接続」）の両方にチェックを入れることが必須**です。詳しい画面手順は [SETUP.md](SETUP.md) の Step 4 を参照してください。
5. 発行されたウェブアプリの URL を開き、サイドメニューの「**システム設定**」で API キー（Gemini / NCBI）を登録し、データベースシートを作成して利用を開始します。

### アップデートと自動同期

- **自動で更新されるもの**：利用できる Gemini モデル一覧（`gemini-models.json`）と、新バージョンの有無確認（`pubmeet-version.json`）のみです。
- **アプリ本体の更新**：`@OnlyCurrentDoc` の権限設計上、アプリが自身のスクリプトを書き換えることはしません。新バージョン公開時はサイドメニューの「**バージョン情報**」に「更新あり」バッジが表示されるため、新しい配布版をコピー（またはソースを反映）し、データベースシートを「コピー先 → 既存のスプレッドシート」で移行してください（API キーと設定は再登録が必要です）。

---

## ディレクトリ構造

```text
pubmeet-public/
├── app/
│   ├── appsscript.json           # GAS マニフェスト（Asia/Tokyo, V8, webapp 設定）
│   ├── js/                       # サーバー側処理（Google Apps Script, 17 ファイル）
│   │   ├── js_api_gemini.js      # Gemini API 通信・応答解析・自動フォールバック
│   │   ├── js_api_ncbi.js        # NCBI E-utilities 通信・XML 解析
│   │   ├── js_app_version.js     # バージョン番号・更新通知の同期
│   │   ├── js_config.js          # 設定定数・シート/列定義
│   │   ├── js_db.js              # DB シート基本操作・拡張列読み書き基盤
│   │   ├── js_db_enrichment.js   # 撤回情報の再照会・引用出力用の書誌取得
│   │   ├── js_db_history.js      # Search_History イベントログ
│   │   ├── js_db_papers.js       # 論文行の保存・削除・シート間コピー/移動
│   │   ├── js_db_translation.js  # アブストラクト翻訳（DB・検索結果共通基盤）
│   │   ├── js_gemini_catalog.js  # Gemini モデルカタログの検査・解決・同期
│   │   ├── js_prompts.js         # Gemini プロンプト・チャット AI 指示文定義
│   │   ├── js_routing.js         # doGet / include / @OnlyCurrentDoc
│   │   ├── js_search_formula.js  # 検索式合成・件数確認・生成/AI調整・自動修正
│   │   ├── js_search_output.js   # PubMed_Output の読み書き・復元
│   │   ├── js_search_pipeline.js # 段階実行（検索式・eLink）と確定工程
│   │   ├── js_settings.js        # 設定・API キー・ステータス・起動時データ
│   │   └── js_utils.js           # 数式化防御・日付正規化・URL/ID 変換・fetchWithRetry・API キー伏せ字・ScriptCache 等
│   ├── html/                     # アプリ本体の画面（HTML / CSS / JavaScript, 30 ファイル）
│   │   ├── html_index.html       # メイン UI シェル
│   │   ├── html_sidebar.html / html_modals.html / html_search.html
│   │   ├── html_database.html / html_settings.html / html_version.html
│   │   ├── html_css_*.html       # 責務別 CSS（7 ファイル）
│   │   ├── html_js_lib_*.html    # DOM 非依存の純粋関数（core / papers / search / export）
│   │   ├── html_js_state.html    # 共有状態（window.PubMeetState）
│   │   └── html_js_*.html        # 画面スクリプト（main / jobs / paper_modal / search_* / database* / settings）
│   └── manual/                   # アプリ内マニュアル（14 ファイル）
│       ├── manual_index.html / manual_sidebar.html / manual_css.html / manual_js.html
│       ├── manual_overview.html / manual_setup.html / manual_search.html
│       ├── manual_selection.html / manual_database.html / manual_tips.html
│       ├── manual_faq.html / manual_troubleshooting.html / manual_notices.html
│       └── manual_license.html   # 著作権表示とライセンス全文
├── gemini-models.json            # 利用できる Gemini モデル一覧（アプリが自動取得）
├── pubmeet-version.json          # 公開バージョン情報（更新通知に利用）
├── SETUP.md                      # 一般利用者向け導入手順書（コピー・デプロイ・権限承認まで）
├── LICENSE                       # GNU AGPL v3.0 ライセンス全文
└── README.md                     # 本ファイル
```

> Google Apps Script 上ではフォルダ階層を持たないフラットな構成で配置されます（`app/js/js_db.js` → `js_db.gs`、`app/html/html_css_base.html` → `html_css_base` 等）。
>
> コード内のコメントに出てくる `tools/` や `.claude/` のファイルは、非公開の開発用リポジトリにある検査スクリプトと開発ルールです。アプリの動作には必要ありません。

---

## 免責事項・データの取り扱い・出典

### 免責事項

- PubMeet は文献の検索・整理を補助する研究支援ツールです。診断・治療などの臨床判断や医療上の助言には使用できません。
- AI が作成する検索式には誤りや取りこぼしがあります。網羅性が重要な調査では、この検索だけに頼らず、検索式と結果を必ずご自身で確認してください。検索式の調整や、重要な論文からの類似論文の探索で補えます。
- 機械翻訳には誤訳が含まれることがあります。引用や研究上の判断には英語の原文を使ってください。
- 本ソフトウェアは無保証で提供され、利用によって生じた損害について開発者は責任を負いません。

### データの取り扱い

PubMeet は利用者ご自身の Google アカウントとスプレッドシート内で動作し、検索結果や論文データ、API キーが開発者に送られることはありません。処理のために外部へ通信する先は次のとおりです。

| 送信先 | 送られるデータ |
| --- | --- |
| Google（Gemini API） | 検索キーワード、著者名、検索式、調整の指示文（調整・自動修正時は現在のヒット件数、適用中の絞り込み条件、PubMed の解釈・警告も含みます） |
| Google（翻訳機能） | 翻訳するアブストラクトの英語原文 |
| NCBI（E-utilities） | 検索式、PMID、NCBI API キー（設定時） |
| GitHub（本リポジトリ） | `gemini-models.json`・`pubmeet-version.json` の読み込みのみ（利用者データは送りません） |
| Google Fonts / cdnjs（Font Awesome） | 画面表示用のフォント・アイコンの読み込みのみ（ブラウザから読み込みます。検索語や論文データなどの利用者データは送りません） |

- 「チャットAIで作成」では、PubMeet からチャット AI へデータを送ることはありません。コピーした指示文（検索キーワードと著者名を含みます。修正用の指示文には、検索式・件数・PubMed の警告なども入ります）を利用者ご自身がチャット AI に送ります。入力した内容の扱いは、各サービスの規約と設定によります。
- Gemini API の無料枠では、送信内容が Google の製品改善に使われ、人が読む場合があります。**患者の個人情報・機密情報・未発表の研究内容を入力しないでください。**
- Gemini API の利用には [Gemini API 追加利用規約](https://aistudio.google.com/docs/terms) への同意が必要です。欧州経済領域（EEA）・スイス・英国からは有料枠でのみ利用できます。

### 出典・商標

- 書誌情報とアブストラクトは NCBI E-utilities を通じて PubMed® から取得しています。Courtesy of the U.S. National Library of Medicine.
- 出版社や著者が著作権を持つ場合があります。シートを公開・再配布する際は、各出版社の利用条件および [NCBI Website and Data Usage Policies and Disclaimers](https://www.ncbi.nlm.nih.gov/home/about/policies/) を確認してください。
- PubMed®、MEDLINE®、MeSH® は米国国立医学図書館（NLM）の登録商標です。Google、Gemini、Google Apps Script、Google スプレッドシートは Google LLC の商標です。
- PubMeet は個人が開発した独立したツールであり、NLM、NCBI、Google が提供・承認・推奨するものではありません。

---

## ライセンス

Copyright (C) 2025-2026 Sierra117-KF

このソフトウェアは [GNU Affero General Public License v3.0（AGPL-3.0）](https://www.gnu.org/licenses/agpl-3.0.html) の下で公開されています（全文は [LICENSE](LICENSE)）。再配布するときは、著作権表示とライセンスの記載を残してください。改変版をウェブアプリとして他者に提供する場合は、AGPL-3.0 に従い、利用者が改変後のソースコードを入手できるようにしてください。
