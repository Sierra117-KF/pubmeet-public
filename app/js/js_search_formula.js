// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_search_formula.js
 * 責務: 検索式（機械フィルタの合成・件数プレビュー・Gemini による生成と対話的調整・警告/0 件時の 1 回自動修正）
 * 依存: js_config.js, js_utils.js, js_api_ncbi.js, js_api_gemini.js,
 *   js_prompts.js（チャット AI 用の修正の指示文）,
 *   js_gemini_catalog.js（モデルと effort の解決）,
 *   js_settings.js（NCBI API キー・失敗時の文）
 * 関連: 確定した検索式で論文を取得する段階実行は js_search_pipeline.js（composePubMedFormula を使う）
 */

/**
 * [ヘルパー] UI パラメータから中核検索式生成（Gemini 向け）の主題ワードを組み立てる
 * 発行年（[dp]）・論文タイプ（[pt]）・全文フリー（[sb]）は機械フィルタとして別結合するため、
 * LLM へは主要キーワードと著者名のみを渡す。
 *
 * @param {object} params - UIからのパラメータ (keyword, author)
 * @return {string} 主題クエリ文字列（主要キーワードが無ければ ""）
 */
function combineSearchTermsFromParams(params) {
  if (!params || !params.keyword || String(params.keyword).trim() === "") {
    return "";
  }
  const keyword = String(params.keyword).trim();
  const author = params.author ? String(params.author).trim() : "";
  return author ? `${keyword} (著者: ${author})` : keyword;
}

/**
 * 手書きの日付条件とみなすフィールドタグ（小文字。長い表記は PubMed の検索詳細に出るものも含む）
 * 画面側（html_js_lib_search.html の FILTER_TAG_GROUPS の「発行年の条件」）と同じ一覧にする。
 */
const MANUAL_DATE_TAGS = [
  "dp", "pdat", "epdat", "ppdat", "edat", "crdt", "mhda",
  "publication date", "electronic publication date", "print publication date",
  "date - publication", "date - entrez", "date - entry", "date - create", "date - mesh",
  "entry date", "create date", "mesh date",
];

/**
 * [ヘルパー] 検索式にユーザーが手動記述した日付フィルタ（MANUAL_DATE_TAGS のタグ）が含まれるかを判定する
 * 含まれている場合は、サーバー側の発行年フィルタ機械付与をスキップして手編集を優先する。
 * タグの取り出し方（引用符の中は見ない・後ろの :noexp / :~N は外す）は、画面側の extractKnownTags() と同じにする。
 * @param {string} formula
 * @return {boolean}
 */
function hasManualDateFilter(formula) {
  const unquoted = String(formula || "").replace(/"[^"]*"/g, " ");
  const tags = unquoted.match(/\[[^[\]]*\]/g) || [];
  return tags.some(function (tag) {
    const name = tag
      .slice(1, -1)
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
      .replace(/ ?: ?(?:noexp|~ ?\d+)$/, "")
      .replace(/ ?- ?/g, " - ");
    return MANUAL_DATE_TAGS.indexOf(name) !== -1;
  });
}

/**
 * [ヘルパー] 生成された PubMed 検索式に全文フリー用フィルタを確実に結合する
 * LLM の出力ブレや誤解釈を防ぎ、指定モードに応じた公式フィルタを機械的に AND 結合する。
 * 式に同じ条件があっても省かない。OR や NOT の中にあると絞り込みが効かず、重ねて AND しても結果は変わらないため。
 * @param {string} formula - PubMed 検索式
 * @param {string} fullTextFree - UI からの全文フリー指定値（"", "pmc", "free"）
 * @return {string} フィルタ適用後の検索式
 */
function applyFullTextFilterToFormula(formula, fullTextFree) {
  const base = formula ? String(formula).trim() : "";
  if (!base) return "";
  const filterConfig = resolveFullTextFilter(fullTextFree);
  if (!filterConfig) return base;
  return "(" + base + ") AND " + filterConfig.filter;
}

/**
 * [ヘルパー] 中核検索式へ論文タイプ（研究デザイン）機械フィルタを結合する
 * 全文フリーと同じ理由で、式に同じ条件があっても省かない。
 * @param {string} formula
 * @param {string} paperType
 * @return {string}
 */
function applyPaperTypeFilterToFormula(formula, paperType) {
  const base = formula ? String(formula).trim() : "";
  if (!base) return "";
  const def = resolvePaperTypeFilter(paperType);
  if (!def || !def.filter) return base;
  return "(" + base + ") AND " + def.filter;
}

/**
 * [ヘルパー] 新着差分フィルタ用の基準日（YYYY/MM/DD）を検証・正規化する
 * 未指定・空文字は指定なしとして ok: true, value: "" を返す。
 * ハイフン区切り（YYYY-MM-DD）や存在しない日付（2026/13/01, 2026/02/29 等）は ok: false を返す。
 * @param {any} value
 * @return {{ ok: boolean, value: string, message?: string }}
 */
function normalizeEntrezDateFrom(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: "" };
  }
  const trimmed = String(value).trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  const m = trimmed.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  if (!m) {
    return {
      ok: false,
      value: "",
      message:
        "新着差分の基準日の形式が正しくありません（YYYY/MM/DD 形式で指定してください）。",
    };
  }
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  if (y < 1800 || y > 2999 || mo < 1 || mo > 12 || d < 1 || d > 31) {
    return {
      ok: false,
      value: "",
      message:
        "新着差分の基準日に有効な日付を指定してください（YYYY/MM/DD 形式）。",
    };
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    return {
      ok: false,
      value: "",
      message:
        "新着差分の基準日に存在しない日付が指定されています（YYYY/MM/DD 形式）。",
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * [ヘルパー] 中核検索式を整形し（cleanSearchFormula と壊れた文字の除去）、長さの上限を確かめる
 * 件数確認・取得・確定・生成・調整の式は composePubMedFormula() を通してすべてここを通る。
 * 空の検査は呼び出し側で行う（空でも ok: true を返す）。
 * @param {string} coreFormula
 * @return {{ ok: boolean, formula: string, message?: string }}
 */
function normalizeCoreFormula(coreFormula) {
  const formula = removeLoneSurrogates(cleanSearchFormula(coreFormula)).trim();
  if (formula.length > CORE_FORMULA_MAX_CHARS) {
    return {
      ok: false,
      formula: formula,
      message: `検索式が長すぎます（上限 ${CORE_FORMULA_MAX_CHARS.toLocaleString()} 字）。`,
    };
  }
  return { ok: true, formula: formula };
}

/**
 * チャット AI への指示文そのもの（前の 3 つが生成用、後の 3 つが修正用）が貼られたことを見分ける目印
 * 修正用は今の検索式を含むので、止めないと直す前の式を回答として取り込んでしまう。
 * 「# 改訂方針」のように、回答の見出しにも使われそうな語は目印にしない。
 * 画面は全角の記号を半角に直してから調べるので、全角括弧などを含む見出しは、その手前までにする。
 * 画面側（html_js_lib_search.html の CHAT_PROMPT_MARKERS）と同じ値にする。
 */
const CHAT_PROMPT_MARKERS = [
  "あなたはPubMedの文献検索エキスパート",
  "# 設計手順",
  "# 出力形式例",
  "あなたはPubMedの検索式設計エキスパート",
  "# 現在の総ヒット数",
  "# 適用中の機械フィルタ",
];

/** 検索式に混ざった日本語（句読点・かな・カナ・漢字・半角カナ）の判定。画面側の JAPANESE_CHAR_PATTERN と同じ範囲にする */
const FORMULA_JAPANESE_PATTERN = /[\u3001-\u30ff\u3400-\u9fff\uff66-\uff9f]/;

/**
 * [ヘルパー] 引用符の外の角括弧（フィールドタグ）の対応を検査する（開閉の不一致・入れ子・空を不可とする）
 * checkPubMedFormulaSyntax() は自動修正の採用判定にも使うので、そちらには足さない。
 * @param {string} formula
 * @return {boolean} 問題なければ true
 */
function hasValidFormulaBrackets(formula) {
  const s = String(formula || "");
  let inQuote = false;
  let openAt = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inQuote = !inQuote;
    } else if (inQuote) {
      continue;
    } else if (ch === "[") {
      if (openAt !== -1) return false;
      openAt = i;
    } else if (ch === "]") {
      if (openAt === -1 || s.slice(openAt + 1, i).trim() === "") return false;
      openAt = -1;
    }
  }
  return openAt === -1;
}

/**
 * [ヘルパー] 外部入力（チャット AI の回答・自作の式）の中核検索式を検証する
 * searchModel が「外部入力」でなければ何も調べない（Gemini の式の構文エラーを止めると、自動修正が動かなくなるため）。
 * 基準は画面側の parsePastedFormula() と同じ（同じ入力例を両方に通す回帰テストでずれを検出する）。
 * @param {string} coreFormula
 * @param {string} searchModel
 * @return {{ ok: boolean, message?: string }}
 */
function validateExternalFormula(coreFormula, searchModel) {
  if (String(searchModel || "").trim() !== EXTERNAL_FORMULA_MODEL_LABEL) {
    return { ok: true };
  }
  const s = String(coreFormula || "");
  const isPrompt = CHAT_PROMPT_MARKERS.some(function (marker) {
    return s.indexOf(marker) !== -1;
  });
  if (isPrompt) {
    return {
      ok: false,
      message:
        "これはチャット AI への指示文です。チャット AI の回答をコピーして貼り付けてください。",
    };
  }
  if (s.indexOf("```") !== -1) {
    return {
      ok: false,
      message:
        "検索式にコードブロックの記号（```）が含まれています。検索式の部分だけを残してください。",
    };
  }
  if (FORMULA_JAPANESE_PATTERN.test(s)) {
    return {
      ok: false,
      message: "検索式に日本語が含まれています。英語の検索式だけを残してください。",
    };
  }
  const syntax = checkPubMedFormulaSyntax(s);
  if (!syntax.ok) {
    return { ok: false, message: syntax.reason };
  }
  if (!hasValidFormulaBrackets(s)) {
    return { ok: false, message: "角括弧 [ ] の対応が正しくありません。" };
  }
  return { ok: true };
}

/**
 * [ヘルパー] 中核検索式へ発行年フィルタ・論文タイプフィルタ・全文フリーフィルタ・新着差分（[edat]）を機械的に合成する
 * 論文タイプ・全文フリーは、中核検索式に同じ条件があっても必ず付ける。
 * 年フィルタだけは、中核検索式に手書きの日付条件（MANUAL_DATE_TAGS）があれば付けずに手書きを優先する。
 *
 * @param {string} coreFormula - 中核検索式
 * @param {object} [options]
 * @param {string} [options.yearPreset] - "last_10"（省略時の既定） | "last_5" | "all" | "custom"
 * @param {string} [options.yearRange] - カスタム年範囲文字列（yearPreset が "custom" のときだけ使う）
 * @param {string} [options.paperType] - 論文タイプ
 * @param {string} [options.fullTextFree] - 全文フリー
 * @param {string} [options.entrezDateFrom] - 新着差分の基準日（YYYY/MM/DD、当日を含む [edat] 下限）
 * @param {number} [options.currentYear] - テスト用の基準年
 * @return {{
 *   ok: boolean,
 *   message?: string,
 *   coreFormula?: string,
 *   finalFormula?: string,
 *   yearSpec?: object,
 *   paperTypeFilter?: object|null,
 *   fullTextFilter?: object|null,
 *   entrezDateFrom?: string,
 *   dateFilterSkipped?: boolean,
 *   appliedFilters?: string[]
 * }}
 */
function composePubMedFormula(coreFormula, options) {
  const normalized = normalizeCoreFormula(coreFormula);
  if (!normalized.ok) {
    return { ok: false, message: normalized.message };
  }
  const core = normalized.formula;
  if (!core) {
    return {
      ok: false,
      message: "検索式が空です。キーワードから生成するか、検索式を入力してください。",
    };
  }
  const opts = options || {};
  const yearSpec = resolveYearRangeFilter(
    opts.yearPreset,
    opts.yearRange,
    opts.currentYear,
  );
  if (!yearSpec.ok) {
    return { ok: false, message: yearSpec.error };
  }

  const deltaDateCheck = normalizeEntrezDateFrom(opts.entrezDateFrom);
  if (!deltaDateCheck.ok) {
    return { ok: false, message: deltaDateCheck.message };
  }

  const paperTypeFilter = resolvePaperTypeFilter(opts.paperType);
  const fullTextFilter = resolveFullTextFilter(opts.fullTextFree);

  let finalFormula = core;
  let dateFilterSkipped = false;
  const appliedFilters = [];

  if (yearSpec.filter) {
    if (hasManualDateFilter(core)) {
      dateFilterSkipped = true;
    } else {
      finalFormula = "(" + finalFormula + ") AND " + yearSpec.filter;
      appliedFilters.push("発行年: " + yearSpec.label);
    }
  } else {
    appliedFilters.push("発行年: 全期間");
  }

  if (paperTypeFilter) {
    finalFormula = applyPaperTypeFilterToFormula(finalFormula, opts.paperType);
    appliedFilters.push("論文タイプ: " + paperTypeFilter.value);
  }

  if (fullTextFilter) {
    finalFormula = applyFullTextFilterToFormula(finalFormula, opts.fullTextFree);
    appliedFilters.push("全文: " + fullTextFilter.label);
  }

  if (deltaDateCheck.value) {
    finalFormula =
      "(" +
      finalFormula +
      ') AND ("' +
      deltaDateCheck.value +
      '"[edat] : "3000"[edat])';
    appliedFilters.push("新着差分: " + deltaDateCheck.value + " 以降");
  }

  return {
    ok: true,
    coreFormula: core,
    finalFormula: finalFormula,
    yearSpec: yearSpec,
    paperTypeFilter: paperTypeFilter,
    fullTextFilter: fullTextFilter,
    entrezDateFrom: deltaDateCheck.value,
    dateFilterSkipped: dateFilterSkipped,
    appliedFilters: appliedFilters,
  };
}

/**
 * [ヘルパー] サーバー側の検索例外を分かりやすい日本語メッセージへ変換する
 * @param {Error} err
 * @return {string}
 */
function formatSearchUnexpectedError(err) {
  const lower = err && err.message ? err.message.toLowerCase() : "";
  if (lower.includes("service invoked too many times")) {
    return "短時間に処理を呼び出しすぎました。少し待ってから再度お試しください。";
  }
  if (lower.includes("timeout")) {
    return "処理がタイムアウトしました。検索条件を絞るか、時間をおいて再度お試しください。";
  }
  if (lower.includes("limit")) {
    return "APIの利用制限に達したか、短時間にリクエストが集中した可能性があります。時間をおいて再度お試しください。";
  }
  return (
    "サーバー側で予期せぬエラーが発生しました。" +
    (err && err.message ? " 詳細: " + err.message : "")
  );
}

/**
 * [ヘルパー] 失敗の文の末尾に、次にできることの案内をつなぐ（理由の文が句点で終わらないときは補う）
 * @param {string} message
 * @param {string} guidance
 * @return {string}
 */
function appendFailureGuidance(message, guidance) {
  const text = String(message || "").trim();
  return text + (!text || /[。.!?！？]$/.test(text) ? "" : "。") + guidance;
}

/**
 * [ヘルパー] eSearch の結果に直したい点（問題警告・0 件・取得上限の超過）があるとき、チャット AI に渡す修正用の指示文を作る
 * 件数確認（runFormulaCountPreview）と論文取得の検索（searchPubMedPmids）の応答に、同じ名前 chatRefinePrompt で入れる。
 * 警告か 0 件なら自動修正と同じ「fix」、上限超過だけなら「Geminiで絞る」と同じ「narrow」の方針にする。
 * 両方あるときは、チャット AI との往復を 1 回で済ませるため、fix に絞り込みの指示を足す。
 * @param {object} composed - composePubMedFormula の戻り値
 * @param {object} searchResult - getPMIDsFromPubMed の戻り値
 * @param {object} safeParams - UI パラメータ (keyword, author)
 * @return {string} 指示文（直したい点が無ければ ""）
 */
function buildChatRefinePromptForResult(composed, searchResult, safeParams) {
  const needsFix =
    countPubMedProblemWarnings(searchResult) > 0 ||
    searchResult.totalCount === 0;
  const isOverLimit = searchResult.totalCount > PUBMED_MAX_RESULTS;
  if (!needsFix && !isOverLimit) return "";
  return buildChatRefineFormulaPrompt({
    currentCoreFormula: composed.coreFormula,
    totalCount: searchResult.totalCount,
    direction: needsFix ? "fix" : "narrow",
    customInstruction:
      needsFix && isOverLimit
        ? `警告の解消とあわせて、ヒット件数も絞ってください（一度に取得できる上限の ${PUBMED_MAX_RESULTS} 件を超えています）。`
        : "",
    keyword: combineSearchTermsFromParams(safeParams),
    queryTranslation: needsFix ? searchResult.queryTranslation : "",
    phrasesNotFound: searchResult.phrasesNotFound,
    fieldsNotFound: searchResult.fieldsNotFound,
    quotedPhrasesNotFound: searchResult.quotedPhrasesNotFound,
    phrasesIgnored: searchResult.phrasesIgnored,
    appliedFilters: composed.appliedFilters,
  });
}

/**
 * [ヘルパー] 合成済み検索式に対して eSearch(retmax=0) で件数・解釈・警告のみを取得する
 * countPubMedFormula / refinePubMedFormula / autoFixPubMedFormula の共通処理。
 * eSearch が失敗した場合も、呼び出し元が生成済みの検索式を画面へ残せるよう data へ式情報を同梱する。
 * 成功時の data.chatRefinePrompt は、チャット AI に渡す修正用の指示文（直したい点が無ければ ""）。
 *
 * @param {string} coreFormula - 中核検索式
 * @param {object} safeParams - UI パラメータ
 * @param {string} ncbiApiKey - NCBI API キー
 * @param {object} [extraData] - 応答の data にマージする追加情報
 * @return {object} { success, data?, message? }
 */
function runFormulaCountPreview(coreFormula, safeParams, ncbiApiKey, extraData) {
  const composed = composePubMedFormula(coreFormula, {
    yearPreset: safeParams.yearPreset,
    yearRange: safeParams.yearRange,
    paperType: safeParams.paperType,
    fullTextFree: safeParams.fullTextFree,
    entrezDateFrom: safeParams.entrezDateFrom,
  });
  if (!composed.ok) {
    return { success: false, message: composed.message };
  }

  const sortDef = resolveSearchSort(safeParams.sort);
  const deltaBaseSearchId =
    composed.entrezDateFrom && safeParams.deltaBaseSearchId
      ? String(safeParams.deltaBaseSearchId).trim().slice(0, 64)
      : "";
  const baseData = Object.assign(
    {
      coreFormula: composed.coreFormula,
      finalFormula: composed.finalFormula,
      formula: composed.finalFormula,
      sort: sortDef.value,
      sortLabel: sortDef.label,
      yearPreset: composed.yearSpec.preset,
      yearRange: composed.yearSpec.rangeText,
      yearLabel: composed.yearSpec.label,
      entrezDateFrom: composed.entrezDateFrom,
      deltaBaseSearchId: deltaBaseSearchId,
      dateFilterSkipped: composed.dateFilterSkipped,
      appliedFilters: composed.appliedFilters,
    },
    extraData || {},
  );

  const searchResult = getPMIDsFromPubMed(composed.finalFormula, ncbiApiKey, {
    retmax: 0,
    sort: sortDef.value,
  });
  if (searchResult === null) {
    return {
      success: false,
      data: Object.assign({}, baseData, { countFailed: true }),
      message: buildNcbiFailureMessage(
        "PubMedでのヒット件数取得に失敗しました。検索式の構文や NCBI APIキー（設定している場合）を確認するか、件数の再確認をもう一度実行してください。",
        ncbiApiKey,
      ),
    };
  }

  const totalCount = searchResult.totalCount;
  const omittedCount = Math.max(0, totalCount - PUBMED_MAX_RESULTS);

  return {
    success: true,
    data: Object.assign({}, baseData, {
      totalCount: totalCount,
      omittedCount: omittedCount,
      queryTranslation: searchResult.queryTranslation || "",
      phrasesNotFound: searchResult.phrasesNotFound || [],
      fieldsNotFound: searchResult.fieldsNotFound || [],
      quotedPhrasesNotFound: searchResult.quotedPhrasesNotFound || [],
      phrasesIgnored: searchResult.phrasesIgnored || [],
      warnings: searchResult.warnings || [],
      chatRefinePrompt: buildChatRefinePromptForResult(
        composed,
        searchResult,
        safeParams,
      ),
    }),
  };
}

/**
 * [ヘルパー] UI パラメータの検証と Gemini による中核検索式生成・機械フィルタ合成を行う
 * generatePubMedFormulaOnly から呼ぶ。
 *
 * @param {object} safeParams
 * @return {{ ok: boolean, response?: object, composed?: object, resolvedModel?: string, resolvedEffort?: string, fallbackNotice?: string, sortDef?: object }}
 */
function generateComposedCoreFormulaForParams(safeParams) {
  const userQuery = combineSearchTermsFromParams(safeParams);
  if (!userQuery) {
    return {
      ok: false,
      response: { success: false, message: "主要キーワードが入力されていません。" },
    };
  }
  // 年範囲の形式ミスで Gemini 呼び出しを無駄にしないよう先に検証する
  const preYearCheck = resolveYearRangeFilter(
    safeParams.yearPreset,
    safeParams.yearRange,
  );
  if (!preYearCheck.ok) {
    return {
      ok: false,
      response: { success: false, message: preYearCheck.error },
    };
  }

  const resolvedModel = resolveGeminiModel(safeParams.searchModel);
  const resolvedEffort = resolveThinkingLevel(
    resolvedModel,
    safeParams.searchEffort,
  );

  const formulaResult = generatePubMedSearchFormula(
    userQuery,
    resolvedModel,
    resolvedEffort,
  );
  if (!formulaResult.ok) {
    const failRes = {
      success: false,
      message:
        formulaResult.errorKind === "api_key_missing"
          ? "Gemini APIキーが未設定のため、「Geminiで作成」は使えません。「システム設定」でキーを登録するか、「チャットAIで作成」を使ってください（キーなしで検索式を作れます）。"
          : appendFailureGuidance(
              "検索式の生成に失敗しました。" + (formulaResult.message || ""),
              "「チャットAIで作成」なら、Gemini API を使わずに検索式を作れます。",
            ),
    };
    if (formulaResult.fallbackNotice) {
      failRes.data = { modelFallbackNotice: formulaResult.fallbackNotice };
    }
    return {
      ok: false,
      response: failRes,
    };
  }

  const composed = composePubMedFormula(formulaResult.formula, {
    yearPreset: safeParams.yearPreset,
    yearRange: safeParams.yearRange,
    paperType: safeParams.paperType,
    fullTextFree: safeParams.fullTextFree,
  });
  if (!composed.ok) {
    const failRes = { success: false, message: composed.message };
    if (formulaResult.fallbackNotice) {
      failRes.data = { modelFallbackNotice: formulaResult.fallbackNotice };
    }
    return {
      ok: false,
      response: failRes,
    };
  }

  // 自動フォールバック時も実際に応答したモデル・effort を履歴へ記録できるよう戻り値を使う
  const actualModel = formulaResult.model || resolvedModel;
  const actualEffort = formulaResult.thinkingLevel || resolvedEffort;

  return {
    ok: true,
    composed: composed,
    resolvedModel: actualModel,
    resolvedEffort: actualEffort,
    fallbackNotice: formulaResult.fallbackNotice || "",
    sortDef: resolveSearchSort(safeParams.sort),
  };
}

/**
 * [UI呼び出し用] Gemini で中核検索式を生成し、機械フィルタ合成結果のみを即座に返す
 * （画面の「Geminiで作成」= 2段階プレビューの Step 1）
 * 検索式生成と PubMed 件数確認（countPubMedFormula）を分離することで、
 * 検索式を先に画面へ表示し、件数確認中の進捗可視化と失敗時の式保持を実現する。
 * @param {object} params
 * @param {string} [params.databaseSheet] - 指定時は Gemini を呼ぶ前に DB シートの存在を確認する
 *   （生成の直後に論文取得まで進める呼び出し方で、後の工程で失敗すると分かっている Gemini 呼び出しを
 *   無駄にしないため。現在の画面は DB シートを渡さない）
 * @return {object} { success, data?, message? }
 */
function generatePubMedFormulaOnly(params) {
  const safeParams = params || {};
  Logger.log("generatePubMedFormulaOnly 開始: params=" + JSON.stringify(safeParams));
  try {
    const dbSheetName = safeParams.databaseSheet
      ? String(safeParams.databaseSheet).trim()
      : "";
    if (
      dbSheetName &&
      !SpreadsheetApp.getActiveSpreadsheet().getSheetByName(dbSheetName)
    ) {
      return {
        success: false,
        message:
          "指定されたデータベースシート「" + dbSheetName + "」が見つかりません。",
      };
    }
    const gen = generateComposedCoreFormulaForParams(safeParams);
    if (!gen.ok) return gen.response;

    return {
      success: true,
      data: {
        coreFormula: gen.composed.coreFormula,
        finalFormula: gen.composed.finalFormula,
        formula: gen.composed.finalFormula,
        sort: gen.sortDef.value,
        sortLabel: gen.sortDef.label,
        yearPreset: gen.composed.yearSpec.preset,
        yearRange: gen.composed.yearSpec.rangeText,
        yearLabel: gen.composed.yearSpec.label,
        dateFilterSkipped: gen.composed.dateFilterSkipped,
        appliedFilters: gen.composed.appliedFilters,
        searchModel: gen.resolvedModel,
        searchEffort: gen.resolvedEffort,
        modelFallbackNotice: gen.fallbackNotice || "",
      },
    };
  } catch (err) {
    Logger.log(
      "generatePubMedFormulaOnlyでエラー: " + err + "\nStack: " + err.stack,
    );
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * [UI呼び出し用] 手動編集した中核検索式＋UIフィルタで eSearch(retmax=0) を実行し件数・解釈・警告を確認する
 * @param {object} params - coreFormula と検索条件。searchModel が「外部入力」のときは構文なども検証し、不正なら NCBI を呼ばない
 * @return {object} { success, data?, message? }
 */
function countPubMedFormula(params) {
  const safeParams = params || {};
  Logger.log("countPubMedFormula 開始");
  try {
    const coreFormula = safeParams.coreFormula
      ? String(safeParams.coreFormula).trim()
      : "";
    if (!coreFormula) {
      return {
        success: false,
        message: "中核検索式が入力されていません。",
      };
    }
    const externalCheck = validateExternalFormula(
      coreFormula,
      safeParams.searchModel,
    );
    if (!externalCheck.ok) {
      return { success: false, message: externalCheck.message };
    }
    const ncbiApiKey = getNcbiApiKey_();

    return runFormulaCountPreview(coreFormula, safeParams, ncbiApiKey);
  } catch (err) {
    Logger.log("countPubMedFormulaでエラー: " + err + "\nStack: " + err.stack);
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * [UI呼び出し用] 現在の中核検索式と総ヒット数をもとに Gemini へ調整（絞る/広げる/カスタム）を依頼し、件数確認まで行う
 * @param {object} params
 * @return {object} { success, data?, message? }
 */
function refinePubMedFormula(params) {
  const safeParams = params || {};
  Logger.log(
    "refinePubMedFormula 開始: direction=" + (safeParams.direction || "custom"),
  );
  try {
    // 合成（composePubMedFormula）より先に Gemini へ送るので、整形と長さの検査をここでも行う
    const normalized = normalizeCoreFormula(safeParams.currentCoreFormula);
    if (!normalized.ok) {
      return { success: false, message: normalized.message };
    }
    const currentCoreFormula = normalized.formula;
    if (!currentCoreFormula) {
      return {
        success: false,
        message: "調整対象の中核検索式がありません。先に検索式を生成してください。",
      };
    }
    const direction = String(safeParams.direction || "custom")
      .trim()
      .toLowerCase();
    if (direction === "fix") {
      return autoFixPubMedFormula(safeParams);
    }
    const customInstruction = safeParams.customInstruction
      ? String(safeParams.customInstruction).trim()
      : "";
    if (
      direction !== "narrow" &&
      direction !== "broaden" &&
      !customInstruction
    ) {
      return {
        success: false,
        message: "調整方針（絞る / 広げる）またはカスタム指示を指定してください。",
      };
    }

    // 年範囲・新着差分基準日の形式ミスで Gemini 呼び出しを無駄にしないよう先に検証する
    const preYearCheck = resolveYearRangeFilter(
      safeParams.yearPreset,
      safeParams.yearRange,
    );
    if (!preYearCheck.ok) {
      return { success: false, message: preYearCheck.error };
    }
    const preDeltaCheck = normalizeEntrezDateFrom(safeParams.entrezDateFrom);
    if (!preDeltaCheck.ok) {
      return { success: false, message: preDeltaCheck.message };
    }

    const ncbiApiKey = getNcbiApiKey_();

    const resolvedModel = resolveGeminiModel(safeParams.searchModel);
    const resolvedEffort = resolveThinkingLevel(
      resolvedModel,
      safeParams.searchEffort,
    );

    const refined = refinePubMedSearchFormulaViaGemini(
      {
        currentCoreFormula: currentCoreFormula,
        totalCount:
          typeof safeParams.totalCount === "number"
            ? safeParams.totalCount
            : parseInt(safeParams.totalCount, 10),
        direction: direction,
        customInstruction: customInstruction,
        keyword: safeParams.keyword || "",
      },
      resolvedModel,
      resolvedEffort,
    );
    if (!refined.ok) {
      const failRes = {
        success: false,
        message:
          refined.errorKind === "api_key_missing"
            ? "Gemini APIキーが未設定のため、Gemini による調整は使えません。「システム設定」でキーを登録するか、「中核検索式を編集する」で検索式を直して「編集した検索式で件数再確認」を押してください。「修正用の指示文をコピー」が表示されているときは、チャット AI にも修正を頼めます。"
            : appendFailureGuidance(
                "検索式の調整に失敗しました。" + (refined.message || ""),
                "「中核検索式を編集する」で検索式を直し、「編集した検索式で件数再確認」で確かめることもできます。",
              ),
      };
      if (refined.fallbackNotice) {
        failRes.data = { modelFallbackNotice: refined.fallbackNotice };
      }
      return failRes;
    }

    const actualModel = refined.model || resolvedModel;
    const actualEffort = refined.thinkingLevel || resolvedEffort;

    return runFormulaCountPreview(refined.formula, safeParams, ncbiApiKey, {
      previousCoreFormula: currentCoreFormula,
      searchModel: actualModel,
      searchEffort: actualEffort,
      modelFallbackNotice: refined.fallbackNotice || "",
    });
  } catch (err) {
    Logger.log("refinePubMedFormulaでエラー: " + err + "\nStack: " + err.stack);
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * [ヘルパー] 文字列配列を重複除去・トリム済みの非空配列に正規化する
 * @param {any} arr
 * @return {string[]}
 */
function normalizeWarningStringList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  arr.forEach(function (item) {
    const val = String(item || "").trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  });
  return out;
}

/**
 * [ヘルパー] PubMed の問題警告総数（PhraseNotFound / FieldNotFound / QuotedPhraseNotFound / PhraseIgnored）を数える
 * OutputMessage（0 件時の "No items found." 等）は含めない。
 * @param {object} info
 * @return {number}
 */
function countPubMedProblemWarnings(info) {
  const src = info || {};
  return (
    normalizeWarningStringList(src.phrasesNotFound).length +
    normalizeWarningStringList(src.fieldsNotFound).length +
    normalizeWarningStringList(src.quotedPhrasesNotFound).length +
    normalizeWarningStringList(src.phrasesIgnored).length
  );
}

/**
 * [ヘルパー] 検索式の基本構文（空・二重引用符開閉・丸括弧対応）を検査する
 * @param {string} formula
 * @return {{ ok: boolean, reason?: string }}
 */
function checkPubMedFormulaSyntax(formula) {
  const s = String(formula || "").trim();
  if (!s) return { ok: false, reason: "検索式が空です。" };
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth < 0) {
        return { ok: false, reason: "閉じ括弧 ')' の対応が崩れています。" };
      }
    }
  }
  if (inQuote) {
    return { ok: false, reason: '二重引用符 (") が閉じていません。' };
  }
  if (depth !== 0) {
    return { ok: false, reason: "丸括弧の開閉数が一致していません。" };
  }
  return { ok: true };
}

/**
 * [ヘルパー] 検索式どうしの同一性比較用に連続空白を圧縮する
 * @param {string} formula
 * @return {string}
 */
function normalizeFormulaForAutoFixCompare(formula) {
  return String(formula || "").replace(/\s+/g, " ").trim();
}

/**
 * [ヘルパー] 自動修正後に許すヒット数の上限を返す（AUTO_FIX_HIT_LIMITS を参照）
 * 元が 1 件以上なら「元の件数 × MAX_GROWTH_RATIO」と GROWTH_FLOOR の大きい方、0 件なら MAX_FROM_ZERO。
 * @param {number} beforeTotal - 自動修正前のヒット数
 * @return {number}
 */
function resolveAutoFixMaxTotalCount(beforeTotal) {
  const before = Math.max(0, Number(beforeTotal) || 0);
  if (before === 0) return AUTO_FIX_HIT_LIMITS.MAX_FROM_ZERO;
  return Math.max(
    before * AUTO_FIX_HIT_LIMITS.MAX_GROWTH_RATIO,
    AUTO_FIX_HIT_LIMITS.GROWTH_FLOOR,
  );
}

/**
 * [ヘルパー] 自動修正候補を採用すべきか厳格に判定する（悪化・無変化・構文崩れ・ヒット数の爆発を拒否）
 *
 * 採用条件:
 *   1. 候補式が空でなく、元の式と異なり、括弧・引用符の対応が崩れていないこと
 *   2. 修正後のヒット数が resolveAutoFixMaxTotalCount() の上限以下であること（発火理由を問わない）
 *   3. 問題警告ありで発火した場合:
 *      問題警告の総数が減少し、かつ「元のヒット数が 1 件以上だったなら修正後も 1 件以上」であること
 *   4. 警告なしの 0 件で発火した場合:
 *      修正後のヒット数が 1 件以上になり、かつ問題警告が増えていないこと
 *
 * @param {{ coreFormula: string, totalCount: number, problemWarningCount: number }} before
 * @param {{ coreFormula: string, totalCount: number, problemWarningCount: number }} after
 * @return {{ adopt: boolean, trigger: "warnings"|"zero_hits"|"none", reason: string, maxTotalCount?: number }}
 *   maxTotalCount はヒット数の上限判定まで進んだときだけ付く
 */
function evaluateAutoFixCandidate(before, after) {
  const b = before || {};
  const a = after || {};
  const beforeWarnings = Math.max(0, Number(b.problemWarningCount) || 0);
  const beforeTotal =
    typeof b.totalCount === "number" && !isNaN(b.totalCount)
      ? b.totalCount
      : parseInt(b.totalCount, 10);
  const safeBeforeTotal = isNaN(beforeTotal) ? 0 : beforeTotal;

  let trigger = "none";
  if (beforeWarnings > 0) {
    trigger = "warnings";
  } else if (safeBeforeTotal === 0) {
    trigger = "zero_hits";
  }
  if (trigger === "none") {
    return { adopt: false, trigger: "none", reason: "no_trigger" };
  }

  const afterFormula = a.coreFormula ? String(a.coreFormula).trim() : "";
  if (!afterFormula) {
    return { adopt: false, trigger: trigger, reason: "empty_formula" };
  }
  if (
    normalizeFormulaForAutoFixCompare(afterFormula) ===
    normalizeFormulaForAutoFixCompare(b.coreFormula || "")
  ) {
    return { adopt: false, trigger: trigger, reason: "unchanged" };
  }
  if (!checkPubMedFormulaSyntax(afterFormula).ok) {
    return { adopt: false, trigger: trigger, reason: "invalid_syntax" };
  }

  const afterWarnings = Math.max(0, Number(a.problemWarningCount) || 0);
  const afterTotal =
    typeof a.totalCount === "number" && !isNaN(a.totalCount)
      ? a.totalCount
      : parseInt(a.totalCount, 10);
  if (isNaN(afterTotal) || afterTotal < 0) {
    return { adopt: false, trigger: trigger, reason: "invalid_count" };
  }

  const maxTotalCount = resolveAutoFixMaxTotalCount(safeBeforeTotal);
  const result = function (adopt, reason) {
    return {
      adopt: adopt,
      trigger: trigger,
      reason: reason,
      maxTotalCount: maxTotalCount,
    };
  };
  if (afterTotal > maxTotalCount) {
    return result(false, "hits_exploded");
  }

  if (trigger === "warnings") {
    if (afterWarnings >= beforeWarnings) {
      return result(false, "warnings_not_reduced");
    }
    if (safeBeforeTotal > 0 && afterTotal <= 0) {
      return result(false, "degraded_to_zero");
    }
    return result(true, "warnings_reduced");
  }

  // trigger === "zero_hits"
  if (afterTotal <= 0) {
    return result(false, "still_zero");
  }
  if (afterWarnings > beforeWarnings) {
    return result(false, "warnings_increased");
  }
  return result(true, "recovered_from_zero");
}

/**
 * [UI呼び出し用] PubMed の問題警告または 0 件を AI に返して 1 回だけ中核検索式を自動修正し、件数を再確認する
 * （2 段階プレビューの条件付き Step 3 専用）
 * 改善を厳格に検証し、悪化・無変化・構文崩れの場合は元の式を維持して返す（自動修正は最大 1 回）。
 *
 * @param {object} params
 * @return {object} { success, data?, message? }
 */
function autoFixPubMedFormula(params) {
  const safeParams = params || {};
  Logger.log("autoFixPubMedFormula 開始");
  try {
    // 合成（composePubMedFormula）より先に Gemini へ送るので、整形と長さの検査をここでも行う
    const normalized = normalizeCoreFormula(safeParams.currentCoreFormula);
    if (!normalized.ok) {
      return { success: false, message: normalized.message };
    }
    const currentCoreFormula = normalized.formula;
    if (!currentCoreFormula) {
      return {
        success: false,
        message: "自動修正対象の中核検索式がありません。",
      };
    }

    // 1 回上限ガード: 既に自動修正を試行済みの場合は再実行しない
    if (safeParams.autoFixAttempted === true) {
      Logger.log("autoFixPubMedFormula: 1 回上限のためスキップします");
      return {
        success: true,
        data: {
          coreFormula: currentCoreFormula,
          autoFixed: {
            applied: false,
            reason: "already_attempted",
            trigger: "none",
            originalFormula: currentCoreFormula,
          },
        },
      };
    }

    const phrasesNotFound = normalizeWarningStringList(
      safeParams.phrasesNotFound,
    );
    const fieldsNotFound = normalizeWarningStringList(
      safeParams.fieldsNotFound,
    );
    const quotedPhrasesNotFound = normalizeWarningStringList(
      safeParams.quotedPhrasesNotFound,
    );
    const phrasesIgnored = normalizeWarningStringList(
      safeParams.phrasesIgnored,
    );
    const beforeWarningCount =
      phrasesNotFound.length +
      fieldsNotFound.length +
      quotedPhrasesNotFound.length +
      phrasesIgnored.length;
    const parsedBeforeTotal =
      typeof safeParams.totalCount === "number"
        ? safeParams.totalCount
        : parseInt(safeParams.totalCount, 10);
    const beforeTotalCount = isNaN(parsedBeforeTotal) ? 0 : parsedBeforeTotal;

    const trigger =
      beforeWarningCount > 0
        ? "warnings"
        : beforeTotalCount === 0
          ? "zero_hits"
          : "none";
    if (trigger === "none") {
      Logger.log(
        "autoFixPubMedFormula: 問題警告なし・1件以上のため自動修正は不要です",
      );
      return {
        success: true,
        data: {
          coreFormula: currentCoreFormula,
          autoFixed: {
            applied: false,
            reason: "no_trigger",
            trigger: "none",
            originalFormula: currentCoreFormula,
            beforeTotalCount: beforeTotalCount,
            beforeWarningCount: beforeWarningCount,
          },
        },
      };
    }

    const preYearCheck = resolveYearRangeFilter(
      safeParams.yearPreset,
      safeParams.yearRange,
    );
    if (!preYearCheck.ok) {
      return { success: false, message: preYearCheck.error };
    }
    const preDeltaCheck = normalizeEntrezDateFrom(safeParams.entrezDateFrom);
    if (!preDeltaCheck.ok) {
      return { success: false, message: preDeltaCheck.message };
    }

    const ncbiApiKey = getNcbiApiKey_();

    // 適用中の機械フィルタ一覧（未指定時は composePubMedFormula から補完）
    let appliedFilters = normalizeWarningStringList(safeParams.appliedFilters);
    if (appliedFilters.length === 0) {
      const preComposed = composePubMedFormula(currentCoreFormula, {
        yearPreset: safeParams.yearPreset,
        yearRange: safeParams.yearRange,
        paperType: safeParams.paperType,
        fullTextFree: safeParams.fullTextFree,
        entrezDateFrom: safeParams.entrezDateFrom,
      });
      if (preComposed.ok && Array.isArray(preComposed.appliedFilters)) {
        appliedFilters = preComposed.appliedFilters;
      }
    }

    const resolvedModel = resolveGeminiModel(safeParams.searchModel);
    const resolvedEffort = resolveThinkingLevel(
      resolvedModel,
      safeParams.searchEffort,
    );
    const keywordContext =
      combineSearchTermsFromParams(safeParams) ||
      (safeParams.keyword ? String(safeParams.keyword).trim() : "");

    const fixed = refinePubMedSearchFormulaViaGemini(
      {
        currentCoreFormula: currentCoreFormula,
        totalCount: beforeTotalCount,
        direction: "fix",
        keyword: keywordContext,
        queryTranslation: safeParams.queryTranslation || "",
        phrasesNotFound: phrasesNotFound,
        fieldsNotFound: fieldsNotFound,
        quotedPhrasesNotFound: quotedPhrasesNotFound,
        phrasesIgnored: phrasesIgnored,
        appliedFilters: appliedFilters,
      },
      resolvedModel,
      resolvedEffort,
    );
    if (!fixed.ok) {
      Logger.log(
        "autoFixPubMedFormula: Gemini 自動修正失敗（元の式を維持）: " +
          (fixed.message || ""),
      );
      return {
        success: false,
        message: "検索式の自動修正に失敗しました。" + (fixed.message || ""),
        data: {
          coreFormula: currentCoreFormula,
          searchModel: fixed.model || resolvedModel,
          searchEffort: fixed.thinkingLevel || resolvedEffort,
          modelFallbackNotice: fixed.fallbackNotice || "",
          autoFixed: {
            applied: false,
            reason: "gemini_failed",
            trigger: trigger,
            originalFormula: currentCoreFormula,
            beforeTotalCount: beforeTotalCount,
            beforeWarningCount: beforeWarningCount,
          },
        },
      };
    }

    const actualModel = fixed.model || resolvedModel;
    const actualEffort = fixed.thinkingLevel || resolvedEffort;
    const candidateFormula = String(fixed.formula || "").trim();

    // eSearch 前の基本検証（空・無変化・構文崩れは無駄な NCBI 呼び出しをせず不採用）
    let preRejectReason = "";
    if (!candidateFormula) {
      preRejectReason = "empty_formula";
    } else if (
      normalizeFormulaForAutoFixCompare(candidateFormula) ===
      normalizeFormulaForAutoFixCompare(currentCoreFormula)
    ) {
      preRejectReason = "unchanged";
    } else if (!checkPubMedFormulaSyntax(candidateFormula).ok) {
      preRejectReason = "invalid_syntax";
    }
    if (preRejectReason) {
      Logger.log(
        "autoFixPubMedFormula: 修正候補を事前不採用（reason=" +
          preRejectReason +
          "、元の式を維持）",
      );
      return {
        success: true,
        data: {
          coreFormula: currentCoreFormula,
          searchModel: actualModel,
          searchEffort: actualEffort,
          modelFallbackNotice: fixed.fallbackNotice || "",
          autoFixed: {
            applied: false,
            reason: preRejectReason,
            trigger: trigger,
            originalFormula: currentCoreFormula,
            candidateFormula: candidateFormula,
            beforeTotalCount: beforeTotalCount,
            beforeWarningCount: beforeWarningCount,
          },
        },
      };
    }

    // 修正候補に対して eSearch(retmax=0) を 1 回だけやり直す
    const previewRes = runFormulaCountPreview(
      candidateFormula,
      safeParams,
      ncbiApiKey,
      {
        previousCoreFormula: currentCoreFormula,
        searchModel: actualModel,
        searchEffort: actualEffort,
        modelFallbackNotice: fixed.fallbackNotice || "",
      },
    );
    if (!previewRes.success || !previewRes.data) {
      Logger.log(
        "autoFixPubMedFormula: 修正後の PubMed 件数確認に失敗（元の式を維持）: " +
          (previewRes.message || ""),
      );
      return {
        success: false,
        message:
          "自動修正後の PubMed 件数確認に失敗しました。元の検索式を維持します。",
        data: {
          coreFormula: currentCoreFormula,
          searchModel: actualModel,
          searchEffort: actualEffort,
          modelFallbackNotice: fixed.fallbackNotice || "",
          autoFixed: {
            applied: false,
            reason: "esearch_failed",
            trigger: trigger,
            originalFormula: currentCoreFormula,
            candidateFormula: candidateFormula,
            beforeTotalCount: beforeTotalCount,
            beforeWarningCount: beforeWarningCount,
          },
        },
      };
    }

    const afterData = previewRes.data;
    const afterWarningCount = countPubMedProblemWarnings(afterData);
    const afterTotalCount =
      typeof afterData.totalCount === "number" ? afterData.totalCount : 0;

    const evalRes = evaluateAutoFixCandidate(
      {
        coreFormula: currentCoreFormula,
        totalCount: beforeTotalCount,
        problemWarningCount: beforeWarningCount,
      },
      {
        coreFormula: afterData.coreFormula || candidateFormula,
        totalCount: afterTotalCount,
        problemWarningCount: afterWarningCount,
      },
    );

    const autoFixedMeta = {
      applied: evalRes.adopt,
      reason: evalRes.reason,
      trigger: evalRes.trigger,
      originalFormula: currentCoreFormula,
      beforeTotalCount: beforeTotalCount,
      afterTotalCount: afterTotalCount,
      beforeWarningCount: beforeWarningCount,
      afterWarningCount: afterWarningCount,
      maxTotalCount:
        typeof evalRes.maxTotalCount === "number" ? evalRes.maxTotalCount : null,
    };

    if (!evalRes.adopt) {
      Logger.log(
        `autoFixPubMedFormula: 採用条件を満たさず元の式を維持 (trigger=${evalRes.trigger}, reason=${evalRes.reason}, count=${beforeTotalCount}->${afterTotalCount}, warnings=${beforeWarningCount}->${afterWarningCount})`,
      );
      autoFixedMeta.candidateFormula = candidateFormula;
      return {
        success: true,
        data: {
          coreFormula: currentCoreFormula,
          searchModel: actualModel,
          searchEffort: actualEffort,
          modelFallbackNotice: fixed.fallbackNotice || "",
          autoFixed: autoFixedMeta,
        },
      };
    }

    Logger.log(
      `autoFixPubMedFormula: 自動修正を採用 (trigger=${evalRes.trigger}, reason=${evalRes.reason}, count=${beforeTotalCount}->${afterTotalCount}, warnings=${beforeWarningCount}->${afterWarningCount})`,
    );
    afterData.autoFixed = autoFixedMeta;
    return {
      success: true,
      data: afterData,
    };
  } catch (err) {
    Logger.log("autoFixPubMedFormulaでエラー: " + err + "\nStack: " + err.stack);
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}
