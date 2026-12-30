// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_prompts.js
 * 責務: Gemini に送るプロンプトの組み立て（PubMed 中核検索式の生成・対話的調整のみ）と、
 *   利用者がチャット AI に貼る指示文の組み立て（生成用と修正用。出力形式に関わる文以外は Gemini 用と同じ）
 *
 * ★ プロンプトの出力形式と、結果を読む側のパース処理は対になっている。
 *    片方を変えたらもう片方も直すこと（.claude/rules/gas-server.md の「Gemini プロンプトと出力パース」）。
 *    - 中核検索式生成 → generatePubMedSearchFormula（cleanSearchFormula）
 *    - 中核検索式調整 → refinePubMedSearchFormulaViaGemini（cleanSearchFormula）
 *    - チャット AI 用の指示文 → parsePastedFormula（html_js_lib_search.html）
 */

/**
 * 中核検索式を生成させる指示文の本文（Gemini 用とチャット AI 用で共有する）
 * 発行年（[dp]）・論文タイプ（[pt]）・全文フリー（[sb]）はアプリ側で機械的に AND 結合するため、
 * LLM には中核の主題検索式のみを出力させる（二重付与・LLM ブレの防止）。
 *
 * @param {object} outputRules - 出力形式に関わる文
 * @param {string} outputRules.lead - 冒頭の段落の最後の文
 * @param {string} outputRules.final - 手順 6
 * @param {string} outputRules.exampleHeading - 例の見出し
 * @return {string} 指示文（ユーザー入力は含まない）
 */
function buildSearchFormulaInstructions(outputRules) {
  return `
あなたはPubMedの文献検索エキスパート（医学司書・系統的レビュー検索式設計者）です。ユーザーが提供するキーワードや検索条件に基づき、PubMedで高い再現率（取りこぼしの少なさ）と実用的な検索件数（ノイズの抑制）を両立する「中核検索式」を生成してください。${outputRules.lead}

# 設計手順

1. 概念分解と AND ブロック数の制御（最重要）:
- ユーザー入力から検索の中核となる主要概念を **2〜3ブロック（原則最大3ブロック）** に整理してください。基本は「対象（P：疾患・患者群）」と「介入／曝露／検査（I）」の独立概念だけを AND で結合します。
- **過剰な AND 結合を避ける**:
  - 入力に並列関係にある語（例: 「A薬 B薬」「XやYの評価指標」「経口 注射」のような同列の介入・検査・比較対象）が含まれる場合、別々の AND ブロックに分けず、**1つの概念ブロック内で OR 結合**するか、中核となる概念（P・I）に絞ってください。
  - 修飾語や一般的性質（例: 重症・外来・入院・長期・補助的・有効性・安全性・リスク因子・有用性等）を安易に独立した AND ブロックにしないでください。抄録に別の表現で書かれるか省略されることが多く、取りこぼしの最大原因になります（中核概念に含めるか、ノイズが極端に膨らむ場合のみ検討してください）。
  - 比較対照（C）やアウトカム（O）は、介入や検査自体が十分特異的であれば無理に AND 結合しないでください。
- 著者名が明示されている場合のみ、[au] タグで AND 結合してください。

2. 語彙展開（MeSH と自由語の併用・具体下位語）:
- 各主要概念ブロック内で、**5〜10個程度**を目安に、関連性の高い MeSH 用語と自由語（同義語・類義語・略語・英国綴り/米国綴り）を OR で結合してください。
- **MeSH と自由語の併用**: 新着論文や MEDLINE 未索引誌には MeSH が付与されないため、すべての主要概念で MeSH（[mh]）と自由語（[tiab]）を必ず OR で併用してください。
- **具体的な下位語・代表名の展開**: 入力に上位の総称概念（薬効クラス名、検査群名、総称的な障害名、運動療法名など）が含まれる場合は、総称語だけでなく論文のタイトル・抄録で実際に使われる代表的な具体薬剤名・具体的検査法・下位症状・同義語も実用的な範囲で OR に含めてください。
- **ノイズ爆発の防止**: 主題と無関係な論文が数万件ヒットするような広すぎる単独一般語（例: therapy[tiab], exercise[tiab], test*[tiab], function[tiab], patient*[tiab] 等）は避けてください。

3. PubMed 構文・フィールドタグ・切り捨て・引用符ルール:
- **フィールドタグの統一**: MeSH は [mh]（下位語を自動で展開）、タイトル・抄録の自由語は [tiab]、著者名は [au] に統一してください。
- **存在しない MeSH を作らない**: 実在に確信が持てない用語・新薬・新しい療法名・日本語の直訳語には [mh] を付けず、必ず [tiab] に回してください。
- **切り捨て（*）の方針**:
  - **自由語（[tiab]）のみ**に使用し、**[mh] には絶対に付けないでください**。
  - **語幹が4文字以上**のときに使い（例: antidepressant*[tiab], chemotherap*[tiab], inflammat*[tiab]）、単数・複数や活用形を効率よくまとめてください。短すぎる・多義的な語幹への切り捨ては避けてください。
  - 切り捨てを使うと PubMed の自動マッピングが効かなくなるため、必ず [mh] と併用してください。
- **二重引用符（"..."）の方針**: 定着した2語以上の医学用語フレーズ（例: "heart failure"[tiab]）や複数語の MeSH（例: "Heart Failure"[mh]）にのみ使い、長い・一般的でない語句を無理に引用符で囲まないでください（QuotedPhraseNotFound の原因になります）。
- 論理演算子（AND / OR / NOT）はすべて大文字、括弧の対応を厳密に正しく保ってください。

4. 機械フィルタの除外（厳守）:
以下の条件はアプリ側で機械的に付与するため、生成する検索式には**絶対に含めないでください**:
- 発行年・日付範囲（[dp]、[pdat]、[Date - Publication] など）
- 論文タイプ・研究デザインフィルタ（[pt]、[Publication Type] など）
- 全文フリーフィルタ（free full text[sb]、"pubmed pmc"[sb] など）
※ユーザー入力中に年号や期間表現、研究デザイン語が含まれていても、それらは含めず主題の中核検索式のみを出力してください。

5. 除外条件: ユーザーが明示的に除外したい語を指定した場合のみ NOT 演算子を使用してください。

${outputRules.final}

${outputRules.exampleHeading}

例1（介入研究: 2型糖尿病 SGLT2阻害薬）:
("Diabetes Mellitus, Type 2"[mh] OR "type 2 diabetes"[tiab] OR "diabetes mellitus"[tiab] OR T2DM[tiab] OR diabetic*[tiab]) AND ("Sodium-Glucose Transporter 2 Inhibitors"[mh] OR "SGLT2 inhibitor*"[tiab] OR SGLT2*[tiab] OR gliflozin*[tiab] OR empagliflozin[tiab] OR dapagliflozin[tiab] OR canagliflozin[tiab])

例2（診断精度研究: 深部静脈血栓症 Dダイマー 超音波検査 診断精度）:
("Venous Thrombosis"[mh] OR "deep vein thrombosis"[tiab] OR "deep venous thrombosis"[tiab] OR DVT[tiab]) AND ("Fibrin Fibrinogen Degradation Products"[mh] OR "D-dimer"[tiab] OR "Ultrasonography"[mh] OR "compression ultrasound"[tiab] OR "duplex ultrasound"[tiab] OR ultrasonograph*[tiab])

例3（予後研究: 肝硬変 サルコペニア 予後）:
("Liver Cirrhosis"[mh] OR cirrhosis[tiab] OR cirrhotic[tiab] OR "end-stage liver disease"[tiab]) AND ("Sarcopenia"[mh] OR sarcopeni*[tiab] OR "muscle wasting"[tiab] OR "skeletal muscle mass"[tiab] OR myopenia[tiab])
  `.trim();
}

/**
 * PubMed の「中核検索式」を Gemini に生成させるプロンプト
 * 文面を変えると過去の精度評価と比べられなくなるため、回帰テストが長さとハッシュを固定している。
 *
 * @param {string} userQuery - ユーザーが入力した主要キーワード・著者条件
 * @return {string} プロンプト
 */
function buildSearchFormulaPrompt(userQuery) {
  const instructions = buildSearchFormulaInstructions({
    lead: "出力は英語の中核検索式のみ1行とし、説明文・見出し・コードブロック記法などの追加テキストは一切含めないでください。",
    final: "6. 出力形式の厳守: 最終的な英語の中核検索式のみを1行で出力し、追加テキストは一切含めないでください。",
    exampleHeading: "# 出力形式例",
  });
  return instructions + "\n\nユーザー入力: " + userQuery;
}

/**
 * 利用者がチャット AI（ChatGPT / Claude / Gemini アプリなど）に貼る指示文の、検索語より前の部分
 * 起動時データで画面へ渡し、画面は後ろに検索語をつなぐだけにする（クリック時にサーバーを待つと、ブラウザがコピーを拒否することがあるため）。
 * 貼り付けられた回答は parsePastedFormula（html_js_lib_search.html）が読む。
 *
 * @return {string} 指示文（末尾は「ユーザー入力: 」）
 */
function buildChatFormulaPromptPrefix() {
  const instructions = buildSearchFormulaInstructions({
    lead: "出力は英語の中核検索式のみを1行で、1つのコードブロックに入れてください。コードブロックの外に説明文や見出しは書かず、確認の質問もしないでください。",
    final:
      "6. 出力形式の厳守: 最終的な英語の中核検索式を1つだけ、1行で、1つのコードブロックに入れて出力してください。コードブロックの外には何も書かないでください。",
    exampleHeading:
      "# 出力形式例（検索式の書き方の例です。回答では検索式を1つのコードブロックに入れてください）",
  });
  return instructions + "\n\nユーザー入力: ";
}

/**
 * 既存の中核検索式をヒット件数・調整方針・PubMed警告に応じて改訂させる指示文（Gemini 用とチャット AI 用で共有する）
 *
 * @param {object} outputRules - 出力形式に関わる文
 * @param {string} outputRules.lead - 冒頭の段落の、出力の仕方を指示する部分
 * @param {string} outputRules.final - 制約の最後の項目
 * @param {object} params
 * @param {string} params.currentCoreFormula - 現在の中核検索式
 * @param {number|null} [params.totalCount] - 現在の総ヒット数
 * @param {string} [params.direction] - "narrow"（絞る） | "broaden"（広げる） | "custom"（カスタム指示） | "fix"（警告・0件からの自動修正）
 * @param {string} [params.customInstruction] - ユーザーからの自由調整指示
 * @param {string} [params.keyword] - 元の主要キーワード（文脈補助）
 * @param {string} [params.queryTranslation] - PubMed の QueryTranslation（direction="fix" 時の文脈補助）
 * @param {string[]} [params.phrasesNotFound] - PhraseNotFound 一覧
 * @param {string[]} [params.fieldsNotFound] - FieldNotFound 一覧
 * @param {string[]} [params.quotedPhrasesNotFound] - QuotedPhraseNotFound 一覧
 * @param {string[]} [params.phrasesIgnored] - PhraseIgnored 一覧
 * @param {string[]} [params.appliedFilters] - 適用中の機械フィルタ表示一覧（式には含めない文脈補助）
 * @return {string} 指示文
 */
function buildRefineFormulaInstructions(outputRules, params) {
  const p = params || {};
  const direction = String(p.direction || "").trim().toLowerCase();
  const toCleanList = function (arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .map(function (v) {
        return String(v || "").trim();
      })
      .filter(Boolean);
  };
  const phrasesNotFound = toCleanList(p.phrasesNotFound);
  const fieldsNotFound = toCleanList(p.fieldsNotFound);
  const quotedPhrasesNotFound = toCleanList(p.quotedPhrasesNotFound);
  const phrasesIgnored = toCleanList(p.phrasesIgnored);
  const appliedFilters = toCleanList(p.appliedFilters);
  const queryTranslation = p.queryTranslation
    ? String(p.queryTranslation).trim()
    : "";

  let goalText = "ユーザーの追加指示に従って中核検索式を改善してください。";
  if (direction === "narrow") {
    goalText =
      "現在の検索式はヒット件数が多すぎるため、主題の精度を保ちつつヒット件数を絞ってください（例: 広すぎる単独一般語の見直し、[tiab] の具体化、MeSH Major Topic [majr] や [ti] の活用、必要に応じた主要概念の明確化）。ただし意図に反して極端に0件にならないよう配慮してください。";
  } else if (direction === "broaden") {
    goalText =
      "現在の検索式はヒット件数が少なすぎるため、主題の関連性を保ちつつヒット件数を広げてください（例: 過剰な AND ブロックの整理・並列概念の OR 統合、関連する同義語・略語・具体下位語・MeSH用語 [mh] の OR 追加、過度な制限条件や [ti] 限定の [tiab] への緩和）。";
  } else if (direction === "fix") {
    goalText = [
      "PubMed から返された警告（PhraseNotFound / FieldNotFound / QuotedPhraseNotFound / PhraseIgnored）またはヒット数 0 件を解消するため、現在の中核検索式を的確に修正してください。",
      "- 警告に挙がった語句・フィールドタグ・引用句を特定して原因を取り除いてください:",
      "  - QuotedPhraseNotFound（引用句が見つかりません）: 問題のある語句の二重引用符を外す・ハイフンや語尾の * を見直す・PubMed で定着した短い語句や同義語に置き換える（例: 稀な長フレーズや \"...*\"[tiab] が原因なら、引用符を外すか一般的なフレーズへ置換する）。",
      "  - PhraseNotFound（見つからない語句）: 実在しない MeSH（[mh]）なら [tiab] へ移すか実在する MeSH に直し、綴り誤りや存在しない語句を自然な医学用語へ修正する。",
      "  - FieldNotFound（不正なフィールドタグ）: 有効な PubMed フィールドタグ（[mh] / [tiab] / [au] 等）へ修正する。",
      "  - PhraseIgnored（無視された語句）: 無視された不要語や壊れた構文を整理する。",
      "- ヒット数が 0 件の場合は、過剰な AND 結合の整理（並列語を 1 ブロック内で OR 統合、修飾語やアウトカム等の過剰 AND を外す）、厳しすぎるフレーズ引用の解除、同義語や上位 MeSH の補完によって 1 件以上ヒットするよう緩和してください（適用中の機械フィルタが原因で 0 件になっている可能性も考慮しつつ、中核検索式に機械フィルタは含めないこと）。",
      "- 警告の出ていない正常な概念ブロックや同義語は必要以上に削らず、元の主題と再現率を損なわないようにしてください。",
    ].join("\n");
  }

  const lines = [
    "あなたはPubMedの検索式設計エキスパートです。現在の「中核検索式」を指示に従って改訂し、" +
      outputRules.lead,
    "",
    "# 改訂方針",
    goalText,
    "",
    "# 制約（重要）",
    "- 発行年（[dp] / [Date - Publication]）・論文タイプ（[pt]）・全文フリー（[sb]）の条件はアプリ側で別途付与するため、特段の明示指示がない限り検索式に含めないでください。",
    "- フィールドタグは [mh] / [majr] / [tiab] / [ti] / [au] の短縮表記に統一してください。",
    "- 切り捨て（*）は自由語 [tiab] の語幹4文字以上のみに使用し、[mh] には絶対に付けないでください。実在に確信がない語に [mh] を付けず [tiab] に回してください。",
    "- 長すぎる・一般的でない語句を無理に二重引用符で囲まないでください。",
    "- PubMed の構文（括弧の対応、AND/OR/NOT の大文字、フィールドタグ）を厳密に正しく保ってください。",
    outputRules.final,
    "",
    "# 元のキーワード",
    p.keyword ? String(p.keyword).trim() : "（未指定）",
    "",
    "# 現在の総ヒット数（フィルタ適用後）",
    typeof p.totalCount === "number" && !isNaN(p.totalCount)
      ? `${p.totalCount} 件`
      : "不明",
  ];

  if (appliedFilters.length > 0 || direction === "fix") {
    lines.push(
      "",
      "# 適用中の機械フィルタ（アプリ側で自動結合・式には含めないこと）",
      appliedFilters.length > 0 ? appliedFilters.join(" / ") : "なし",
    );
  }

  lines.push(
    "",
    "# 現在の中核検索式",
    String(p.currentCoreFormula || "").trim(),
  );

  if (queryTranslation) {
    lines.push("", "# PubMed 解釈（QueryTranslation）", queryTranslation);
  }

  const warningLines = [];
  if (phrasesNotFound.length > 0) {
    warningLines.push(
      "- 見つからない語句（PhraseNotFound）: " + phrasesNotFound.join(" / "),
    );
  }
  if (fieldsNotFound.length > 0) {
    warningLines.push(
      "- 不正なフィールドタグ（FieldNotFound）: " + fieldsNotFound.join(" / "),
    );
  }
  if (quotedPhrasesNotFound.length > 0) {
    warningLines.push(
      "- 見つからない引用句（QuotedPhraseNotFound）: " +
        quotedPhrasesNotFound.join(" / "),
    );
  }
  if (phrasesIgnored.length > 0) {
    warningLines.push(
      "- 無視された語句（PhraseIgnored）: " + phrasesIgnored.join(" / "),
    );
  }
  if (warningLines.length > 0) {
    lines.push("", "# PubMed から返された警告・エラー", warningLines.join("\n"));
  }

  if (p.customInstruction && String(p.customInstruction).trim()) {
    lines.push("", "# ユーザーからの追加指示", String(p.customInstruction).trim());
  }

  return lines.join("\n");
}

/**
 * 既存の中核検索式を Gemini に改訂させるプロンプト
 * 生成用と同じく、回帰テストが長さとハッシュを固定している。
 *
 * @param {object} params - buildRefineFormulaInstructions の params
 * @return {string} プロンプト
 */
function buildRefineSearchFormulaPrompt(params) {
  return buildRefineFormulaInstructions(
    {
      lead: "改訂後の英語の中核検索式のみを出力してください。説明文やコードブロック記法は一切含めないでください。",
      final: "- 出力は改訂後の中核検索式のみを1行で返してください。",
    },
    params,
  );
}

/**
 * 利用者がチャット AI に貼る、既存の中核検索式の修正用の指示文
 * 件数や警告が入るので、件数確認・論文取得の応答に含めて画面へ渡す（クリック時にサーバーを待つと、ブラウザがコピーを拒否することがあるため）。
 * 貼り付けられた回答は parsePastedFormula（html_js_lib_search.html）が読む。
 *
 * @param {object} params - buildRefineFormulaInstructions の params
 * @return {string} 指示文
 */
function buildChatRefineFormulaPrompt(params) {
  return buildRefineFormulaInstructions(
    {
      lead: "改訂後の英語の中核検索式のみを1行で、1つのコードブロックに入れて出力してください。コードブロックの外に説明文や見出しは書かず、確認の質問もしないでください。",
      final:
        "- 出力は改訂後の中核検索式を1つだけ、1行で、1つのコードブロックに入れて返してください。",
    },
    params,
  );
}
