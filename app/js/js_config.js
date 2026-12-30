// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_config.js
 * 責務: アプリ全体で共有する設定定数の管理
 *
 * ★ GASでは同一プロジェクト内の全ファイルがグローバルスコープを共有するため、
 *    ここに定義した定数・関数は他の全 .js ファイルから直接参照可能。
 *
 * ★ Gemini モデルの一覧は js_gemini_catalog.js、アプリのバージョン番号は js_app_version.js にある。
 */

// ============================================================
// スプレッドシートの構造
// シート名・列番号はここだけで定義し、各ファイルはこの定数を参照する。
// 構造を変えるときは .claude/rules/sheets.md も更新すること。
// ============================================================

/**
 * システム用シートの名前
 * @type {{OUTPUT: string, TEMPLATE: string, HISTORY: string}}
 */
const SHEET_NAMES = {
  OUTPUT: "PubMed_Output", // 検索結果の一時保存
  TEMPLATE: "Database_Template", // 新規 DB シートのコピー元
  HISTORY: "Search_History", // イベント追記型の検索履歴
};

/**
 * DB 一覧に出さず、削除もできないシート
 * @type {string[]}
 */
const SYSTEM_SHEET_NAMES = [
  SHEET_NAMES.OUTPUT,
  SHEET_NAMES.TEMPLATE,
  SHEET_NAMES.HISTORY,
];

/**
 * 検索式生成・調整プロンプトのバージョン識別子（Search_History に記録）
 * プロンプト仕様を大きく変えたときはここを更新する。
 * @type {string}
 */
const PROMPT_VERSION = "2026-12-eval-v3";

/**
 * 外部入力（チャット AI の回答・自作の式）の検索で、履歴の「検索モデルID」に記録する名前
 * searchModel にこの値が入っているときだけ、サーバーは検索式の構文なども検証する（validateExternalFormula）
 * @type {string}
 */
const EXTERNAL_FORMULA_MODEL_LABEL = "外部入力";

/**
 * 中核検索式の最大文字数（長すぎる式が履歴のセル上限で切れ、復元した式が壊れるのを防ぐ）
 * @type {number}
 */
const CORE_FORMULA_MAX_CHARS = 5000;

/**
 * 検索式の自動修正（autoFixPubMedFormula）で、修正後のヒット数に掛ける上限
 * 警告を消す代わりに式を緩めすぎて、ヒット数が爆発する修正を採用しないためのもの。
 * - MAX_GROWTH_RATIO: 元のヒット数が 1 件以上のとき、修正後は元の何倍までを許すか
 * - GROWTH_FLOOR:     元のヒット数が少ないときの下限（上限が「元の件数 × 倍率」と「この値」の大きい方になる）
 * - MAX_FROM_ZERO:    元のヒット数が 0 件のとき、修正後に許す最大件数
 * 値の根拠（2026-12 の評価 13 ケース × 3 回）:
 * - 採用された自動修正の最大の増え方は 431 → 1,875 件（約 4.4 倍）で、再現率も上がっていた。
 * - 自動修正は機械フィルタ（発行年・論文タイプ・全文フリー）を合成した後の件数で判定する。
 *   合成後の件数は評価で中央値が約 160 件だったため、0 件起点は評価時の取得上限 300 件の 10 倍として決めた。
 *   取得上限（PUBMED_MAX_RESULTS）を 500 件にした後も、評価をやり直すまでこの値は据え置く。
 *   （フィルタ合成前の中核式だけの件数は中央値が約 1,600 件で、合成後とは 1 桁違う点に注意）
 * @type {{MAX_GROWTH_RATIO: number, GROWTH_FLOOR: number, MAX_FROM_ZERO: number}}
 */
const AUTO_FIX_HIT_LIMITS = {
  MAX_GROWTH_RATIO: 5,
  GROWTH_FLOOR: 1000,
  MAX_FROM_ZERO: 3000,
};

/**
 * 1 回の検索で取得する最大件数（eSearch の retmax）。PubMed_Output のデータ行数（2 行目から）も同じ
 * @type {number}
 */
const PUBMED_MAX_RESULTS = 500;

/**
 * 1 枚の DB シートに保存・読み込みできる最大の論文数
 * 件数は「2 行目以降で B 列（Title）が空でない行の数」で数える
 * @type {number}
 */
const DB_MAX_PAPERS = 1000;

/**
 * DB シートの読み込み（loadDatabaseSheet）を分割するときの 1 チャンクの件数
 * @type {number}
 */
const DB_LOAD_CHUNK_SIZE = 250;

/**
 * NCBI E-utilities の通信設定
 * - REQUEST_INTERVAL_MS: 連続呼び出しの間隔（350ms 以上空ける規約）
 * - EFETCH_CHUNK_SIZE:   1 回の eFetch で取得する最大 PMID 件数
 * - GET_MAX_URL_LENGTH:  この長さを超えるリクエストは自動的に POST 送信へ切り替える（414 エラー防止）
 * @type {{REQUEST_INTERVAL_MS: number, EFETCH_CHUNK_SIZE: number, GET_MAX_URL_LENGTH: number}}
 */
const NCBI_CONFIG = {
  REQUEST_INTERVAL_MS: 350,
  EFETCH_CHUNK_SIZE: 100,
  GET_MAX_URL_LENGTH: 1800,
};

/**
 * スクリプトプロパティのキー名（大文字小文字を区別）
 * @type {Object<string, string>}
 */
const PROP_KEYS = {
  GEMINI_API_KEY: "Gemini_API_KEY",
  NCBI_API_KEY: "NCBI_API_KEY",
  SEARCH_MODEL: "SEARCH_MODEL",
  SEARCH_EFFORT: "SEARCH_EFFORT",
  LAST_SEARCH_META: "LAST_SEARCH_META",
  GEMINI_MODEL_CATALOG: "GEMINI_MODEL_CATALOG",
  APP_VERSION_INFO: "APP_VERSION_INFO", // 前回取得できた公開バージョン情報 { fetchedAt, info } の JSON
};

/** Google スプレッドシートのシート名上限文字数 */
const MAX_SHEET_NAME_LENGTH = 100;

/** Google スプレッドシート 1 セルあたりの文字数上限 */
const SHEET_CELL_MAX_CHARS = 50000;

/** LanguageApp.translate に 1 回で渡す最大文字数（API 上限 5,000 文字に余裕を持たせる） */
const TRANSLATION_MAX_CHARS = 4500;

/** 書き込み系操作のドキュメントロック待機時間（ミリ秒） */
const SHEET_LOCK_TIMEOUT_MS = 15000;

/**
 * 全文フリー絞り込みモードの定義
 * UIのセレクト値から、PubMed 検索式へサーバー側で確実に AND 結合するフィルタ句を引く。
 * - label:        Search Word 列やログ向けの表示名
 * - filter:       PubMed の検索フィルタ句
 * - requirePmcId: true の場合、eFetch 後にも PMCID の有無を二重チェックする
 * @type {Object<string, {label: string, filter: string, requirePmcId: boolean}>}
 */
const FULL_TEXT_FILTERS = {
  pmc: {
    label: "PMC全文公開のみ",
    filter: '"pubmed pmc"[sb]',
    requirePmcId: true,
  },
  free: {
    label: "全文フリー（PMC＋出版社サイト）",
    filter: "free full text[sb]",
    requirePmcId: false,
  },
};

/**
 * UI の全文フリー指定値（"pmc" / "free"）からフィルタ定義を解決する
 * @param {string} value - UI からの fullTextFree 値
 * @return {{label: string, filter: string, requirePmcId: boolean}|null} 未指定・不正値は null
 */
function resolveFullTextFilter(value) {
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "pmc") return FULL_TEXT_FILTERS.pmc;
  if (normalized === "free") return FULL_TEXT_FILTERS.free;
  return null;
}

/**
 * eSearch の並び順定義（NCBI E-utilities esearch.fcgi 公式 sort パラメータ値）
 * @type {Object<string, {value: string, label: string, ncbiSort: string}>}
 */
const SEARCH_SORT_OPTIONS = {
  relevance: {
    value: "relevance",
    label: "関連度順（Best Match）",
    ncbiSort: "relevance",
  },
  pub_date: {
    value: "pub_date",
    label: "出版日 新しい順",
    ncbiSort: "pub_date",
  },
};

/**
 * UI の並び順指定値から eSearch 用のソート定義を解決する（既定は relevance）
 * @param {string} value
 * @return {{value: string, label: string, ncbiSort: string}}
 */
function resolveSearchSort(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "pub_date" || normalized === "pubdate" || normalized === "date") {
    return SEARCH_SORT_OPTIONS.pub_date;
  }
  return SEARCH_SORT_OPTIONS.relevance;
}

/**
 * 論文タイプ（研究デザイン）機械フィルタ定義
 * 中核検索式から分離し、サーバー実行時に機械的に AND 結合する。
 * @type {Array<{value: string, label: string, filter: string, aliases?: string[]}>}
 */
const PAPER_TYPE_FILTERS = [
  {
    value: "システマティックレビューまたはメタアナリシス",
    label: "システマティックレビューまたはメタアナリシス",
    filter: '("Systematic Review"[pt] OR "Meta-Analysis"[pt])',
  },
  {
    value: "システマティックレビュー",
    label: "システマティックレビュー",
    filter: '"Systematic Review"[pt]',
    aliases: ["systematic review"],
  },
  {
    value: "メタアナリシス",
    label: "メタアナリシス",
    filter: '"Meta-Analysis"[pt]',
    aliases: ["meta-analysis"],
  },
  {
    value: "RCT",
    label: "RCT（ランダム化比較試験）",
    filter: '"Randomized Controlled Trial"[pt]',
    aliases: ["randomized controlled trial"],
  },
  {
    value: "臨床試験",
    label: "臨床試験（Clinical Trial）",
    filter: '"Clinical Trial"[pt]',
    aliases: ["clinical trial"],
  },
  {
    value: "観察研究",
    label: "観察研究（コホート・症例対照・横断など）",
    // [pt] だけでは、コホート研究などの MeSH が付いた論文の大半が外れる
    filter:
      '("Observational Study"[pt] OR "Cohort Studies"[mh] OR "Case-Control Studies"[mh] OR "Cross-Sectional Studies"[mh])',
    aliases: ["observational study"],
  },
  {
    value: "ガイドライン",
    label: "ガイドライン（Practice Guideline）",
    filter: '("Practice Guideline"[pt] OR "Guideline"[pt])',
    aliases: ["guideline", "practice guideline"],
  },
  {
    value: "レビュー",
    label: "レビュー（Review）",
    filter: '"Review"[pt]',
    aliases: ["review"],
  },
  {
    value: "コホート研究",
    label: "コホート研究",
    filter: '("Cohort Studies"[mh] OR cohort[tiab])',
    aliases: ["cohort"],
  },
  {
    value: "症例対照研究",
    label: "症例対照研究",
    filter: '("Case-Control Studies"[mh] OR "case-control"[tiab])',
    aliases: ["case-control"],
  },
  {
    value: "横断研究",
    label: "横断研究",
    filter: '("Cross-Sectional Studies"[mh] OR "cross-sectional"[tiab])',
    aliases: ["cross-sectional"],
  },
  {
    value: "症例報告",
    label: "症例報告（Case Reports）",
    filter: '"Case Reports"[pt]',
    aliases: ["case reports", "case report"],
  },
];

/**
 * UI の論文タイプ指定値から機械フィルタ定義を解決する
 * @param {string} value
 * @return {{value: string, label: string, filter: string}|null}
 */
function resolvePaperTypeFilter(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (let i = 0; i < PAPER_TYPE_FILTERS.length; i++) {
    const def = PAPER_TYPE_FILTERS[i];
    if (def.value.toLowerCase() === lower) return def;
    if (
      Array.isArray(def.aliases) &&
      def.aliases.some(function (a) {
        return a.toLowerCase() === lower;
      })
    ) {
      return def;
    }
  }
  return null;
}

/**
 * 発行年プリセットおよび年範囲入力から PubMed の [dp] フィルタ句を解決する
 * - yearPreset: "last_10"（既定・当年を含む暦年 10 年） | "last_5"（当年を含む暦年 5 年） | "all" | "custom"
 * - last_10 / last_5 は下限だけを付ける。当年を上限にすると、発行日が翌年の先行公開論文が漏れるうえ、
 *   履歴に残した範囲を年が明けてから復元したときに、新しい年の論文が対象から外れる
 * - yearPreset が未指定なら既定の last_10。customYearRange は yearPreset が "custom" のときだけ読む
 *
 * @param {string} [yearPreset] - 期間プリセット
 * @param {string} [customYearRange] - 年範囲入力（yearPreset が "custom" のときだけ使う。例: "2020-2023", "2022", "2020-", "-2023"）
 * @param {number} [currentYear] - 基準年（省略時は現在年）
 * @return {{
 *   ok: boolean,
 *   preset: string,
 *   fromYear: number|null,
 *   toYear: number|null,
 *   filter: string,
 *   label: string,
 *   rangeText: string,
 *   error?: string
 * }}
 */
function resolveYearRangeFilter(yearPreset, customYearRange, currentYear) {
  const nowYear =
    typeof currentYear === "number" && !isNaN(currentYear)
      ? currentYear
      : new Date().getFullYear();
  const preset = String(yearPreset || "").trim().toLowerCase() || "last_10";
  const rawCustom = String(customYearRange || "").trim();

  if (preset === "all") {
    return {
      ok: true,
      preset: "all",
      fromYear: null,
      toYear: null,
      filter: "",
      label: "全期間",
      rangeText: "全期間",
    };
  }

  if (preset === "last_5") {
    // 当年を含めた 5 暦年（例: 2026 年なら 2022 年以降）
    const fromY = nowYear - 4;
    return {
      ok: true,
      preset: "last_5",
      fromYear: fromY,
      toYear: null,
      filter: `("${fromY}"[dp] : "3000"[dp])`,
      label: `過去5年 (${fromY}年以降)`,
      rangeText: `${fromY}-`,
    };
  }

  if (preset === "last_10") {
    // 当年を含めた 10 暦年（例: 2026 年なら 2017 年以降）
    const fromY = nowYear - 9;
    return {
      ok: true,
      preset: "last_10",
      fromYear: fromY,
      toYear: null,
      filter: `("${fromY}"[dp] : "3000"[dp])`,
      label: `過去10年 (${fromY}年以降)`,
      rangeText: `${fromY}-`,
    };
  }

  if (preset === "custom") {
    if (!rawCustom) {
      return {
        ok: false,
        preset: "custom",
        fromYear: null,
        toYear: null,
        filter: "",
        label: "",
        rangeText: "",
        error: "発行年の範囲を入力してください（例: 2020-2023、2022、2020-）。",
      };
    }

    // 全角ハイフン・波ダッシュ・全角数字を半角へ正規化
    const normalized = rawCustom
      .replace(/[０-９]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
      })
      .replace(/[〜～ー−–—:：]/g, "-")
      .replace(/\s+/g, "");

    // 単年: "2022" または "2022年"
    const singleMatch = normalized.match(/^(\d{4})年?$/);
    if (singleMatch) {
      const y = parseInt(singleMatch[1], 10);
      if (y >= 1800 && y <= 2100) {
        return {
          ok: true,
          preset: "custom",
          fromYear: y,
          toYear: y,
          filter: `"${y}"[dp]`,
          label: `${y}年`,
          rangeText: String(y),
        };
      }
    }

    // 範囲: "2020-2023"
    const rangeMatch = normalized.match(/^(\d{4})年?-(\d{4})年?$/);
    if (rangeMatch) {
      let y1 = parseInt(rangeMatch[1], 10);
      let y2 = parseInt(rangeMatch[2], 10);
      if (y1 >= 1800 && y1 <= 2100 && y2 >= 1800 && y2 <= 2100) {
        if (y1 > y2) {
          const tmp = y1;
          y1 = y2;
          y2 = tmp;
        }
        return {
          ok: true,
          preset: "custom",
          fromYear: y1,
          toYear: y2,
          filter: `("${y1}"[dp] : "${y2}"[dp])`,
          label: `${y1}-${y2}`,
          rangeText: `${y1}-${y2}`,
        };
      }
    }

    // 以降: "2020-" または "2020年以降" / "2020以降"
    const fromOnlyMatch = normalized.match(/^(\d{4})(?:年?以降|-)$/);
    if (fromOnlyMatch) {
      const y1 = parseInt(fromOnlyMatch[1], 10);
      if (y1 >= 1800 && y1 <= 2100) {
        return {
          ok: true,
          preset: "custom",
          fromYear: y1,
          toYear: null,
          filter: `("${y1}"[dp] : "3000"[dp])`,
          label: `${y1}年以降`,
          rangeText: `${y1}-`,
        };
      }
    }

    // 以前: "-2023" または "2023年以前" / "2023以前"
    const toOnlyMatch =
      normalized.match(/^-(\d{4})年?$/) ||
      normalized.match(/^(\d{4})年?以前$/);
    if (toOnlyMatch) {
      const y2 = parseInt(toOnlyMatch[1], 10);
      if (y2 >= 1800 && y2 <= 2100) {
        return {
          ok: true,
          preset: "custom",
          fromYear: null,
          toYear: y2,
          filter: `("1800"[dp] : "${y2}"[dp])`,
          label: `${y2}年以前`,
          rangeText: `-${y2}`,
        };
      }
    }

    return {
      ok: false,
      preset: "custom",
      fromYear: null,
      toYear: null,
      filter: "",
      label: "",
      rangeText: "",
      error:
        "発行年の形式が正しくありません。「2020-2023」「2022」「2020-」「-2023」のように 4 桁の西暦で指定してください。",
    };
  }

  // 未知のプリセット値は既定の過去 10 年（当年を含む暦年 10 年）へフォールバック
  const fromY = nowYear - 9;
  return {
    ok: true,
    preset: "last_10",
    fromYear: fromY,
    toYear: null,
    filter: `("${fromY}"[dp] : "3000"[dp])`,
    label: `過去10年 (${fromY}年以降)`,
    rangeText: `${fromY}-`,
  };
}

/**
 * NCBI eLink API（芋づる式探索）のモード定義
 * - mode:              UI / 内部識別子
 * - linkName:          NCBI elink.fcgi の linkname パラメータ値
 * - origin:            Search_History / LAST_SEARCH_META に記録する由来種別
 * - label:             UI 表示名（詳細）
 * - shortLabel:        ボタン・バッジ向けの短縮名
 * - originLabelPrefix: Search Word / 由来詳細の先頭プレフィックス（末尾に PMID を結合）。
 *                      検索履歴の「もう一度取得」が末尾の "PMID:数字" を読み戻すので（画面の parseElinkHistoryEntry）、"PMID:" で終える
 * @type {Object<string, {mode: string, linkName: string, origin: string, label: string, shortLabel: string, originLabelPrefix: string}>}
 */
const ELINK_MODES = {
  similar: {
    mode: "similar",
    linkName: "pubmed_pubmed",
    origin: "elink_similar",
    label: "類似論文（Similar articles）",
    shortLabel: "類似論文",
    originLabelPrefix: "Similar to PMID:",
  },
  citedin: {
    mode: "citedin",
    linkName: "pubmed_pubmed_citedin",
    origin: "elink_citedin",
    label: "被引用論文（Cited by）",
    shortLabel: "被引用論文",
    originLabelPrefix: "Cited by PMID:",
  },
  refs: {
    mode: "refs",
    linkName: "pubmed_pubmed_refs",
    origin: "elink_refs",
    label: "参考文献（References）",
    shortLabel: "参考文献",
    originLabelPrefix: "References of PMID:",
  },
};

/**
 * モード名または NCBI linkname から ELINK_MODES の定義を解決する
 * @param {string} modeOrLinkName
 * @return {{mode: string, linkName: string, origin: string, label: string, shortLabel: string, originLabelPrefix: string}|null}
 */
function resolveElinkMode(modeOrLinkName) {
  if (!modeOrLinkName) return null;
  const key = String(modeOrLinkName).trim().toLowerCase();
  if (ELINK_MODES[key]) return ELINK_MODES[key];
  const modes = Object.keys(ELINK_MODES);
  for (let i = 0; i < modes.length; i++) {
    const def = ELINK_MODES[modes[i]];
    if (
      def.linkName.toLowerCase() === key ||
      def.origin.toLowerCase() === key
    ) {
      return def;
    }
  }
  return null;
}

/**
 * 検索履歴シート（Search_History）の列定義（イベント追記型ログ）
 * @type {Array<{id: string, header: string, key: string, isDateTime?: boolean, isNumber?: boolean}>}
 */
const SEARCH_HISTORY_COLUMNS = [
  { id: "SEARCH_ID", header: "SearchID", key: "searchId" },
  { id: "EVENT_TYPE", header: "イベント種別", key: "eventType" },
  { id: "EXECUTED_AT", header: "実行日時", key: "executedAt", isDateTime: true },
  { id: "DATABASE_SHEET", header: "対象DB", key: "databaseSheet" },
  { id: "ORIGIN", header: "由来種別", key: "origin" },
  { id: "KEYWORD", header: "検索キーワード", key: "keyword" },
  { id: "AUTHOR", header: "著者", key: "author" },
  { id: "YEAR_RANGE", header: "発行年範囲", key: "yearRange" },
  { id: "PAPER_TYPE", header: "論文タイプ", key: "paperType" },
  { id: "FULL_TEXT_FREE", header: "全文フリー", key: "fullTextFree" },
  { id: "SORT", header: "並び順", key: "sort" },
  { id: "MAX_RESULTS", header: "取得上限", key: "maxResults", isNumber: true },
  { id: "CORE_FORMULA", header: "中核検索式", key: "coreFormula" },
  { id: "FINAL_FORMULA", header: "合成最終式", key: "finalFormula" },
  { id: "QUERY_TRANSLATION", header: "QueryTranslation", key: "queryTranslation" },
  { id: "TOTAL_COUNT", header: "総ヒット数", key: "totalCount", isNumber: true },
  { id: "FETCHED_COUNT", header: "取得件数", key: "fetchedCount", isNumber: true },
  { id: "OMITTED_COUNT", header: "未取得件数（上限超過）", key: "omittedCount", isNumber: true },
  { id: "SEARCH_MODEL", header: "検索モデルID", key: "searchModel" },
  { id: "SEARCH_EFFORT", header: "検索Effort", key: "searchEffort" },
  { id: "PROMPT_VERSION", header: "プロンプト版", key: "promptVersion" },
  { id: "SAVED_COUNT", header: "保存件数", key: "savedCount", isNumber: true },
  { id: "DUPLICATE_COUNT", header: "重複スキップ件数", key: "duplicateCount", isNumber: true },
  { id: "ORIGIN_LABEL", header: "由来詳細", key: "originLabel" },
];

/**
 * SEARCH_HISTORY_COLUMNS の id から列番号（1 始まり）を引く表
 * @type {Object<string, number>}
 */
const SEARCH_HISTORY_COL = SEARCH_HISTORY_COLUMNS.reduce(function (acc, col, i) {
  acc[col.id] = i + 1;
  return acc;
}, {});

/** Search_History シートの列数 */
const SEARCH_HISTORY_COLUMN_COUNT = SEARCH_HISTORY_COLUMNS.length;

/**
 * データベースシートの列定義（A 列から順）
 *
 * - header:   1 行目のヘッダー名。getDatabaseSheetNames が大文字小文字を無視して照合する
 * - key:      loadDatabaseSheet が返す論文オブジェクトのキー（フロントが参照する）
 * - optional: true なら、ヘッダーが空でも DB シートとみなす
 *
 * PubMed_Output も A〜I 列は同じ並び（J 列 Search Word だけが無い）。
 * saveToDatabaseSheet は PubMed_Output の B〜I をそのまま DB の B〜I へコピーする。
 *
 * @type {Array<{id: string, header: string, key: string, optional?: boolean}>}
 */
const DB_COLUMNS = [
  { id: "NO", header: "No.", key: "No" },
  { id: "TITLE", header: "Title", key: "Title" },
  { id: "ABSTRACT", header: "Abstract", key: "Abstract" },
  { id: "YEAR", header: "Publication Year", key: "Publication Year" },
  { id: "JOURNAL", header: "Journal", key: "Journal" },
  { id: "AUTHORS", header: "Author", key: "Authors", optional: true },
  { id: "PUBMED_URL", header: "PubMed", key: "PubMed URL", optional: true },
  { id: "PMC_URL", header: "PMC", key: "PMC URL", optional: true },
  { id: "DOI_URL", header: "DOI", key: "DOI URL", optional: true },
  { id: "SEARCH_WORD", header: "Search Word", key: "SearchKeyword" },
];

/**
 * DB_COLUMNS の id から列番号（1 始まり）を引く表。例: DB_COL.TITLE === 2
 * @type {Object<string, number>}
 */
const DB_COL = DB_COLUMNS.reduce(function (acc, col, i) {
  acc[col.id] = i + 1;
  return acc;
}, {});

/** DB シートの列数（A〜J） */
const DB_COLUMN_COUNT = DB_COLUMNS.length;

/** PubMed_Output の列数（A〜I。DB の Search Word 列を除いた並び） */
const OUTPUT_COLUMN_COUNT = DB_COL.DOI_URL;

/**
 * PubMed_Output の 1 行目の見出し（A〜I、OUTPUT_COLUMN_COUNT 個）
 * シートが無いときに ensurePubMedOutputSheet が書き込む。並びは DB_COLUMNS の先頭 9 列と同じ。
 * 読み込み・保存は列番号（DB_COL）で行い見出し名を照合しないので、表示用の名前（既存シートの見出しに合わせている）。
 * @type {Array<string>}
 */
const OUTPUT_HEADERS = [
  "No.",
  "Title",
  "Abstract",
  "Publication Year",
  "Journal",
  "Author",
  "PubMed URL",
  "PMC URL",
  "DOI URL",
];

/**
 * 後方互換な拡張列の定義（DB シートの K 列以降・PubMed_Output の J 列以降に必要に応じて自動追加）
 * ユーザー独自列との名前衝突を避けるため PM_ 接頭辞を付ける。安全性と手動絞り込みに直結する 3 列と、
 * アブストラクトの日本語訳（PM_AbstractJa。C 列の原文を残すため別列に保存する）の 4 列に限定する。
 *
 * 新しい列は必ず末尾に足す。ensureExtraColumns() は不足している列をこの並び順で右端へ足すため、
 * 末尾に置けば既存シートでも新規シートでも同じ位置（PubMed_Output の M 列・DB シートの N 列）になる。
 *
 * - id:     内部識別子
 * - header: 1 行目のヘッダー名（大文字小文字を無視して照合）
 * - key:    論文オブジェクトのキー（フロント・サーバー共通）
 * - isDate: true の場合、書き込み時に書式なしテキスト("@")を適用し、読み込み時に日付正規化を行う
 *
 * @type {Array<{id: string, header: string, key: string, isDate?: boolean}>}
 */
const EXTRA_COLUMNS = [
  { id: "PUB_TYPES", header: "PM_PubTypes", key: "PM_PubTypes" },
  {
    id: "RETRACTION_STATUS",
    header: "PM_RetractionStatus",
    key: "PM_RetractionStatus",
  },
  {
    id: "RETRACTION_CHECKED_AT",
    header: "PM_RetractionCheckedAt",
    key: "PM_RetractionCheckedAt",
    isDate: true,
  },
  { id: "ABSTRACT_JA", header: "PM_AbstractJa", key: "PM_AbstractJa" },
];

/** EXTRA_COLUMNS の id 一覧 */
const EXTRA_COLUMN_IDS = EXTRA_COLUMNS.map(function (col) {
  return col.id;
});

/**
 * PubMed 取得時・シート出力時の欠損プレースホルダー定数（サーバー正本）
 * getInitialAppState() 経由でフロントエンドへ共有し、空表示・翻訳除外判定を統一する。
 * @type {{
 *   TITLE: string,
 *   ABSTRACT: string,
 *   ABSTRACT_TEXT: string,
 *   YEAR: string,
 *   JOURNAL: string,
 *   AUTHORS: string,
 *   EMPTY_ABSTRACT_MARKERS: string[]
 * }}
 */
const PLACEHOLDER_VALUES = {
  TITLE: "No Title",
  ABSTRACT: "No Abstract",
  ABSTRACT_TEXT: "No Abstract Text",
  YEAR: "No Year",
  JOURNAL: "No Journal",
  AUTHORS: "Unknown Author",
  EMPTY_ABSTRACT_MARKERS: ["No Abstract", "No Abstract Text"],
};

/**
 * チャンク翻訳（translateAbstractsChunk）の 1 バッチあたりの件数
 * 1 件 150ms 待機＋翻訳 API 応答 0.3〜0.8 秒として 1 バッチ約 6〜12 秒。進捗が滑らかに進み、GAS 6 分制限にも十分余裕がある。
 * @type {number}
 */
const TRANSLATION_CHUNK_SIZE = 12;

/**
 * translateAbstractsChunk が 1 回に受け付ける最大件数（クライアントの改変や誤用で 6 分制限を超えないための上限）
 * @type {number}
 */
const TRANSLATION_CHUNK_MAX_TARGETS = 50;

/**
 * チャンク翻訳でこの回数だけ連続して翻訳 API が失敗したら、そのバッチの残りを打ち切る（1 日のクォータ切れ等）
 * @type {number}
 */
const TRANSLATION_CHUNK_MAX_CONSECUTIVE_ERRORS = 3;

/**
 * 詳細モーダル 1 件対訳（translateSingleAbstract）で受け付ける最大文字数
 * @type {number}
 */
const SINGLE_TRANSLATION_MAX_CHARS = 20000;

/**
 * UI のチャンク取得（fetchPapersChunkByPmids）で 1 バッチに取得する論文数
 * 500 件検索なら 10 バッチ。逐次実行＋バッチ間 350ms＋fetchWithRetry() で NCBI のレート制限に余裕を持たせる。
 * @type {number}
 */
const EFETCH_UI_CHUNK_SIZE = 50;

/**
 * Gemini 自動フォールバックで次のモデルを試し始めてよい経過時間の上限（ミリ秒: 150 秒）
 * GAS の 6 分制限と、後続の eSearch の実行時間を確保するためのガード。
 * 試すモデル数には上限を設けず（カタログの全モデルが対象）、この時間だけで打ち切る。
 * @type {number}
 */
const GEMINI_FALLBACK_TIME_BUDGET_MS = 150000;

/**
 * Gemini モデル別クールダウン印の ScriptCache キー接頭辞（後ろにモデル ID を連結）
 * @type {string}
 */
const GEMINI_COOLDOWN_CACHE_PREFIX = "GEMINI_COOLDOWN:";

/**
 * 一時レート制限（rate_limited: RPM/TPM 等）時のモデル冷却時間（秒）
 * @type {number}
 */
const GEMINI_COOLDOWN_RATE_LIMITED_SEC = 90;

/**
 * 混雑（overloaded: HTTP 503）時のモデル冷却時間（秒: 5 分）
 * @type {number}
 */
const GEMINI_COOLDOWN_OVERLOADED_SEC = 300;

/**
 * 一時的なサーバーエラー・通信エラー（server_error / network_error）時のモデル冷却時間（秒）
 * @type {number}
 */
const GEMINI_COOLDOWN_TEMPORARY_ERROR_SEC = 90;

/**
 * モデル未存在・廃止（model_unavailable: HTTP 404）時のモデル冷却時間（秒: 6 時間）
 * @type {number}
 */
const GEMINI_COOLDOWN_MODEL_UNAVAILABLE_SEC = 21600;

/**
 * モデル冷却時間の下限（秒）。CacheService.put に 0 秒以下を渡して例外になるのを防ぐ
 * @type {number}
 */
const GEMINI_COOLDOWN_MIN_SEC = 60;

/**
 * モデル冷却時間の上限（秒: 6 時間）。CacheService の最大 TTL（21600 秒）に合わせる
 * @type {number}
 */
const GEMINI_COOLDOWN_MAX_SEC = 21600;
