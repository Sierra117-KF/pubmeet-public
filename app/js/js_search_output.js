// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_search_output.js
 * 責務: 検索結果の一時保管（PubMed_Output シートの用意・クリア・書き込み・復元読み込み）、
 *   軽量参照メタデータ LAST_SEARCH_META
 * 依存: js_config.js, js_utils.js, js_db.js（拡張列・保存済み照合）, js_db_history.js（復元時の正本参照）
 */

/**
 * [ヘルパー] LAST_SEARCH_META 用の軽量参照オブジェクトを組み立てる（ScriptProperties 9KB 上限対策）
 * 長大な QueryTranslation や長い検索式は書き込まず、Search_History の searchId 参照だけを置く。
 * @param {object} info
 * @return {object}
 */
function buildLightLastSearchMeta(info) {
  const src = info || {};
  const rawKeyword = src.keyword ? String(src.keyword).trim() : "";
  return {
    searchId: src.searchId ? String(src.searchId).trim() : "",
    databaseSheet: src.databaseSheet ? String(src.databaseSheet).trim() : "",
    origin: src.origin ? String(src.origin).trim() : "search",
    originLabel: src.originLabel
      ? String(src.originLabel).trim().slice(0, 120)
      : "",
    count: typeof src.count === "number" ? src.count : 0,
    firstPmid: src.firstPmid ? String(src.firstPmid).trim() : "",
    keyword: rawKeyword.slice(0, 200),
  };
}

/**
 * [ヘルパー] 前回の検索参照メタデータをスクリプトプロパティへ保存する
 * メタデータ保存の失敗で検索本体を失敗させないよう、例外は握ってログに記録する。
 * @param {object} meta - 保存する軽量メタデータ
 */
function saveLastSearchMeta(meta) {
  try {
    const light = buildLightLastSearchMeta(meta);
    PropertiesService.getScriptProperties().setProperty(
      PROP_KEYS.LAST_SEARCH_META,
      JSON.stringify(light),
    );
  } catch (err) {
    Logger.log("前回検索メタデータの保存に失敗（処理は続行）: " + err);
  }
}

/**
 * [ヘルパー] 保存済みの前回検索メタデータをクリアする
 */
function clearLastSearchMeta() {
  try {
    const props = PropertiesService.getScriptProperties();
    if (typeof props.deleteProperty === "function") {
      props.deleteProperty(PROP_KEYS.LAST_SEARCH_META);
    } else {
      props.setProperty(PROP_KEYS.LAST_SEARCH_META, "");
    }
  } catch (err) {
    Logger.log("前回検索メタデータの削除に失敗（処理は続行）: " + err);
  }
}

/**
 * [ヘルパー] 保存済みの前回検索メタデータを読み込む
 * @return {object|null} メタデータ。未保存または壊れている場合は null
 */
function loadLastSearchMeta() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(
      PROP_KEYS.LAST_SEARCH_META,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    Logger.log("前回検索メタデータの読み込みに失敗: " + err);
    return null;
  }
}

/**
 * [ヘルパー] PubMed_Output の 1 行（1 列目が index 0）が空行（データ終端）かどうかを判定する
 * Title / Abstract / PubMed URL のすべてが空のときだけ終端とみなし、
 * アブストラクト欠損行などで読み込みが途中で打ち切られるのを防ぐ。
 * @param {Array<any>} row - 1 行分の配列（A 列が index 0）
 * @param {number} [colCount] - 読み込んだ列数（省略時は row.length）
 * @return {boolean}
 */
function isPubMedOutputRowEmpty(row, colCount) {
  if (!row || !Array.isArray(row)) return true;
  const cols = typeof colCount === "number" ? colCount : row.length;
  const titleStr =
    cols >= DB_COL.TITLE && row[DB_COL.TITLE - 1]
      ? String(row[DB_COL.TITLE - 1]).trim()
      : "";
  const absStr =
    cols >= DB_COL.ABSTRACT && row[DB_COL.ABSTRACT - 1]
      ? String(row[DB_COL.ABSTRACT - 1]).trim()
      : "";
  const urlStr =
    cols >= DB_COL.PUBMED_URL && row[DB_COL.PUBMED_URL - 1]
      ? String(row[DB_COL.PUBMED_URL - 1]).trim()
      : "";
  return titleStr === "" && absStr === "" && urlStr === "";
}

/**
 * [ヘルパー] PubMed_Output シートに一時保管されている有効データ行数を返す
 * loadPubMedOutputSheet と同じ基準（2行目から連続する非空行）で数える。
 * @param {Sheet} [pubmedSheet] - 省略時はアクティブスプレッドシートから取得
 * @return {number} 一時保管されている論文数（シート無し・エラー時は 0）
 */
function getPubMedOutputCount(pubmedSheet) {
  try {
    const sheet =
      pubmedSheet ||
      SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAMES.OUTPUT);
    if (!sheet) return 0;
    const lastRow = Math.min(sheet.getLastRow(), PUBMED_MAX_RESULTS + 1);
    if (lastRow < 2) return 0;
    const maxCols =
      typeof sheet.getMaxColumns === "function"
        ? Math.min(DB_COL.PUBMED_URL, sheet.getMaxColumns())
        : DB_COL.PUBMED_URL;
    if (maxCols < DB_COL.TITLE) return 0;
    const values = sheet.getRange(2, 1, lastRow - 1, maxCols).getValues();
    let count = 0;
    for (let i = 0; i < values.length; i++) {
      if (isPubMedOutputRowEmpty(values[i], maxCols)) break;
      count++;
    }
    return count;
  } catch (err) {
    Logger.log("PubMed_Output の件数取得に失敗: " + err);
    return 0;
  }
}

/**
 * [ヘルパー] PubMed_Output シートのデータ行（2行目以降）を拡張列を含めて安全にクリアする
 * 固定 9 列ではなく、存在する最終列までクリアして前回の拡張列データ残留を防ぐ。
 * @param {Sheet} pubmedSheet - PubMed_Output シートオブジェクト
 */
function clearPubMedOutputSheet(pubmedSheet) {
  if (!pubmedSheet) return;
  const lastRow = pubmedSheet.getLastRow();
  if (lastRow < 2) return;
  const lastCol =
    typeof pubmedSheet.getLastColumn === "function"
      ? pubmedSheet.getLastColumn()
      : OUTPUT_COLUMN_COUNT;
  const targetCols = Math.max(OUTPUT_COLUMN_COUNT, lastCol);
  const maxCols =
    typeof pubmedSheet.getMaxColumns === "function"
      ? Math.min(targetCols, pubmedSheet.getMaxColumns())
      : targetCols;
  if (maxCols < 1) return;
  pubmedSheet.getRange(2, 1, lastRow - 1, maxCols).clearContent();
}

/**
 * [ヘルパー] PubMed_Output シートを取得する。無ければ先頭に自動作成し、基本 9 列の見出しを書き込む。
 * 保存（saveToDatabaseSheet）と一時保管の読み込みはこのシートを正本にするため、
 * 誤って削除されていても検索結果の確定時に作り直す。
 * - 既存シートが空（1 行目も含めてデータ無し）の場合も見出しを補完し、列数が基本 9 列未満なら末尾へ追加する。
 * - 既にヘッダーやデータがあるシートの見た目（見出し・書式・列幅）は変更しない。
 * - 拡張列（PM_ 列）はここでは作らない。displayPubMedDataToSheet が ensureExtraColumns で必要な分だけ足す。
 * - 行数は insertSheet の既定のまま（足りなければ displayPubMedDataToSheet が追加する）。
 *   列数も既定のままで、基本 9 列に満たないときだけ 9 列まで補う。
 * 呼び出し元は withDocumentLock() 内で実行すること（同時実行で 2 枚作らないため）。
 * @param {Spreadsheet} ss
 * @return {Sheet}
 */
function ensurePubMedOutputSheet(ss) {
  let sheet = ss.getSheetByName(SHEET_NAMES.OUTPUT);
  const isNew = !sheet;
  if (isNew) {
    sheet = ss.insertSheet(SHEET_NAMES.OUTPUT, 0);
    Logger.log("一時保管シート「" + SHEET_NAMES.OUTPUT + "」を自動作成しました。");
  }

  const maxCols =
    typeof sheet.getMaxColumns === "function"
      ? sheet.getMaxColumns()
      : OUTPUT_COLUMN_COUNT;
  if (
    maxCols < OUTPUT_COLUMN_COUNT &&
    typeof sheet.insertColumnsAfter === "function"
  ) {
    sheet.insertColumnsAfter(maxCols, OUTPUT_COLUMN_COUNT - maxCols);
  }

  if (isNew || sheet.getLastRow() === 0) {
    const headerRange = sheet.getRange(1, 1, 1, OUTPUT_COLUMN_COUNT);
    headerRange.setValues([OUTPUT_HEADERS.slice(0, OUTPUT_COLUMN_COUNT)]);
    if (typeof headerRange.setFontWeight === "function") {
      headerRange.setFontWeight("bold");
    }
    if (typeof headerRange.setBackground === "function") {
      headerRange.setBackground("#f3f3f3");
    }
    if (typeof sheet.setColumnWidth === "function") {
      sheet.setColumnWidth(DB_COL.NO, 60);
      sheet.setColumnWidth(DB_COL.TITLE, 300);
      sheet.setColumnWidth(DB_COL.ABSTRACT, 400);
    }
  }
  return sheet;
}

/**
 * [ヘルパー] 取得した論文情報を PubMed_Output シートに出力する
 * 列の並びは DB シートの A〜I 列と同じ（js_config.js の DB_COLUMNS）。
 * 拡張列データがある（またはシートに既に拡張列がある）場合は J 列以降へも書き込む。
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Array} papers - URL キー付きの論文情報の配列
 * @param {Sheet} targetSheet - 出力先のシートオブジェクト (PubMed_Output)
 */
function displayPubMedDataToSheet(papers, targetSheet) {
  if (!papers || papers.length === 0) {
    Logger.log("表示する論文データがありません。");
    return;
  }
  if (!targetSheet) {
    Logger.log("出力先シートが指定されていません。");
    return;
  }

  const outputData = papers.map((paper, index) => [
    index + 1,
    sanitizeSheetTextCell(paper.Title || PLACEHOLDER_VALUES.TITLE),
    sanitizeSheetTextCell(paper.Abstract || PLACEHOLDER_VALUES.ABSTRACT),
    sanitizeSheetTextCell(paper["Publication Year"] || PLACEHOLDER_VALUES.YEAR),
    sanitizeSheetTextCell(paper.Journal || PLACEHOLDER_VALUES.JOURNAL),
    sanitizeSheetTextCell(paper.Authors || PLACEHOLDER_VALUES.AUTHORS),
    paper["PubMed URL"] || "",
    paper["PMC URL"] || "",
    paper["DOI URL"] || "",
  ]);

  const neededLastRow = 1 + outputData.length;
  const maxRows = targetSheet.getMaxRows();
  if (neededLastRow > maxRows) {
    targetSheet.insertRowsAfter(maxRows, neededLastRow - maxRows);
  }
  const maxCols =
    typeof targetSheet.getMaxColumns === "function"
      ? targetSheet.getMaxColumns()
      : OUTPUT_COLUMN_COUNT;
  if (
    maxCols < OUTPUT_COLUMN_COUNT &&
    typeof targetSheet.insertColumnsAfter === "function"
  ) {
    targetSheet.insertColumnsAfter(maxCols, OUTPUT_COLUMN_COUNT - maxCols);
  }

  targetSheet
    .getRange(2, 1, outputData.length, OUTPUT_COLUMN_COUNT)
    .setValues(outputData);

  // 拡張列の値がある、または PubMed_Output に既に拡張列がある場合は拡張列をすべて確保して書き込む
  const existingExtraMap = resolveExtraColumnMap(
    targetSheet,
    OUTPUT_COLUMN_COUNT,
  );
  if (
    hasAnyExtraColumnValues(papers) ||
    Object.keys(existingExtraMap).length > 0
  ) {
    const ss =
      typeof targetSheet.getParent === "function"
        ? targetSheet.getParent()
        : SpreadsheetApp.getActiveSpreadsheet();
    const tz = getSpreadsheetTimeZoneSafe(ss);
    const extraColMap = ensureExtraColumns(
      targetSheet,
      EXTRA_COLUMN_IDS,
      OUTPUT_COLUMN_COUNT,
    );
    writeExtraColumnsForRows(targetSheet, 2, papers, extraColMap, tz);
  }

  Logger.log(
    outputData.length +
      "件の論文情報を" +
      targetSheet.getName() +
      "シートに出力しました。",
  );
}

/**
 * [ヘルパー] Search_History の yearRange 文字列から UI 復元用の yearPreset / yearRange を組み立てる
 * @param {string} yearRangeStr
 * @return {{ yearPreset: string, yearRange: string }}
 */
function parseRestoredYearSpec(yearRangeStr) {
  const raw = String(yearRangeStr || "").trim();
  if (!raw) return { yearPreset: "last_10", yearRange: "" };
  if (
    raw === "全期間" ||
    raw.toLowerCase() === "all" ||
    raw === "式内で直接指定"
  ) {
    return { yearPreset: "all", yearRange: "" };
  }
  return { yearPreset: "custom", yearRange: raw };
}

/**
 * [ヘルパー] 新着差分検索の由来詳細ラベル（Search_History / LAST_SEARCH_META 用）をサーバー側で組み立てる
 * 一時保管の読み込みで parseDeltaOriginLabel() が読み戻すので、文面を変えるときは両方を直す
 * （ユーザーの履歴に残っている今までの文面も読めるようにする）。
 * @param {string} entrezDateFrom - 正規化済みの YYYY/MM/DD（空なら "" を返す）
 * @param {string} [deltaBaseSearchId] - 基準になった履歴の SearchID
 * @return {string}
 */
function buildDeltaOriginLabel(entrezDateFrom, deltaBaseSearchId) {
  if (!entrezDateFrom) return "";
  const baseId = String(deltaBaseSearchId || "").trim().slice(0, 64);
  if (baseId) {
    return (
      "新着差分: " + entrezDateFrom + " 以降（基準 SearchID: " + baseId + "）"
    );
  }
  return "新着差分: " + entrezDateFrom + " 以降";
}

/**
 * [ヘルパー] buildDeltaOriginLabel() のラベルから、新着差分の基準日と基準の SearchID を取り出す
 * Search_History に専用の列が無いので、条件を戻すときはラベルから読む。
 * @param {string} originLabel
 * @return {{ entrezDateFrom: string, deltaBaseSearchId: string }|null} 新着差分のラベルでなければ null
 */
function parseDeltaOriginLabel(originLabel) {
  const match = String(originLabel || "")
    .trim()
    .match(/^新着差分: (\d{4}\/\d{2}\/\d{2}) 以降(?:（基準 SearchID: (.+)）)?$/);
  return match
    ? { entrezDateFrom: match[1], deltaBaseSearchId: match[2] || "" }
    : null;
}

/**
 * [ヘルパー] loadPubMedOutputSheet が「一時保管データ無し」のときに返す data
 * @return {object}
 */
function buildEmptyPubMedOutputData() {
  return {
    papers: [],
    searchId: "",
    origin: "search",
    originLabel: "",
    coreFormula: "",
    finalFormula: "",
    formula: "",
    queryTranslation: "",
    searchModel: "",
    searchEffort: "",
    totalCount: 0,
    omittedCount: 0,
    searchParams: null,
    databaseSheet: "",
    hasMeta: false,
    savedPmids: [],
  };
}

/**
 * [ヘルパー] PubMed_Output のデータ行を論文オブジェクトの配列として読む
 * - Title / Abstract / PubMed URL のすべてが空の行（isPubMedOutputRowEmpty）で打ち切る
 * - 拡張列は存在するものだけ読み、PMID / PMCID / DOI を URL 列から取り出して足す
 * @param {Spreadsheet} ss
 * @param {Sheet} pubmedSheet - PubMed_Output シート
 * @return {Array<object>} 論文オブジェクト（データが無ければ空配列）
 */
function readPubMedOutputPapers(ss, pubmedSheet) {
  const lastRow = Math.min(pubmedSheet.getLastRow(), PUBMED_MAX_RESULTS + 1);
  if (lastRow < 2) return [];

  const baseColCount =
    typeof pubmedSheet.getMaxColumns === "function"
      ? Math.min(OUTPUT_COLUMN_COUNT, pubmedSheet.getMaxColumns())
      : OUTPUT_COLUMN_COUNT;
  if (baseColCount < DB_COL.TITLE) return [];

  const tz = getSpreadsheetTimeZoneSafe(ss);
  const extraColMap = resolveExtraColumnMap(pubmedSheet, OUTPUT_COLUMN_COUNT);
  const readCols = Math.max(baseColCount, getMaxExtraColumnIndex(extraColMap));
  const values = pubmedSheet.getRange(2, 1, lastRow - 1, readCols).getValues();
  const outputColumns = DB_COLUMNS.slice(0, OUTPUT_COLUMN_COUNT);
  const papers = [];

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    if (isPubMedOutputRowEmpty(row, readCols)) break;

    const paper = {};
    outputColumns.forEach(function (col, colIdx) {
      const raw = colIdx < row.length ? row[colIdx] : "";
      paper[col.key] = serializeSheetCellValue(raw);
    });
    Object.assign(paper, extractExtraValuesFromRow(row, extraColMap, tz));
    paper.PMID = extractPmidFromUrl(paper["PubMed URL"]);
    paper.PMCID = extractPmcIdFromUrl(paper["PMC URL"]);
    paper.DOI = extractDoiFromUrl(paper["DOI URL"]);
    papers.push(paper);
  }
  return papers;
}

/**
 * [ヘルパー] 復元した検索条件を、画面のフォームに戻せる searchParams の形にする
 * @param {{ keyword: string, author: string, yearRange: string, paperType: string, fullTextFree: string }} fields
 *   - 呼び出し元で文字列に整えた値（yearRange は Search_History と同じ表記）
 * @param {string} sort - 並び順
 * @return {object} searchParams（取得上限は含めない。画面は常に現行の上限を使う）
 */
function buildRestoredSearchParams(fields, sort) {
  const yearRestored = parseRestoredYearSpec(fields.yearRange);
  return {
    keyword: fields.keyword,
    author: fields.author,
    yearPreset: yearRestored.yearPreset,
    yearRange: yearRestored.yearRange,
    paperType: fields.paperType,
    fullTextFree: fields.fullTextFree,
    sort: sort,
  };
}

/**
 * [ヘルパー] Search_History の search 行（findSearchHistoryById の値）から検索のメタデータを復元する
 * 検索式由来（origin === "search"）のときだけ検索式・検索条件と、式を作ったモデル名・effort も戻す。
 * @param {object} restored - restorePubMedOutputMeta の途中結果（この関数が書き換える）
 * @param {object} histEntry - Search_History の search 行
 * @param {number} paperCount - PubMed_Output の論文数
 */
function applySearchHistoryToRestoredMeta(restored, histEntry, paperCount) {
  restored.hasMeta = true;
  restored.origin = histEntry.origin || restored.origin || "search";
  restored.originLabel = histEntry.originLabel || restored.originLabel || "";
  restored.totalCount =
    typeof histEntry.totalCount === "number" ? histEntry.totalCount : paperCount;
  restored.omittedCount =
    typeof histEntry.omittedCount === "number"
      ? histEntry.omittedCount
      : Math.max(0, restored.totalCount - paperCount);
  restored.databaseSheet = histEntry.databaseSheet || restored.databaseSheet;

  if (restored.origin !== "search") return;
  restored.coreFormula = histEntry.coreFormula || "";
  restored.finalFormula = histEntry.finalFormula || "";
  restored.queryTranslation = histEntry.queryTranslation || "";
  restored.searchModel = histEntry.searchModel || "";
  restored.searchEffort = histEntry.searchEffort || "";
  restored.searchParams = buildRestoredSearchParams(
    {
      keyword: histEntry.keyword || "",
      author: histEntry.author || "",
      yearRange: histEntry.yearRange,
      paperType: histEntry.paperType || "",
      fullTextFree: histEntry.fullTextFree || "",
    },
    resolveSearchSort(histEntry.sort).value,
  );
  // 新着差分で取得した結果なら、その条件も戻す（戻さないと、差分の件数を見せたまま全期間で検索してしまう）
  const delta = parseDeltaOriginLabel(restored.originLabel);
  if (delta) Object.assign(restored.searchParams, delta);
}

/**
 * [ヘルパー] 前回検索時の軽量メタデータ（LAST_SEARCH_META）が PubMed_Output の中身と一致する場合だけ、
 * 検索式・検索条件・由来などを復元する
 * - 新形式: searchId から Search_History の該当 search 行を完全復元する
 * - Search_History 行が手動削除されていても、非検索式由来は軽量メタから由来情報を復元する
 * - 検索式由来で Search_History 行が見つからないときは、軽量メタのキーワードだけを最低限復元する
 * @param {Spreadsheet} ss
 * @param {object|null} meta - loadLastSearchMeta() の値
 * @param {Array<object>} papers - PubMed_Output の論文（1 件以上）
 * @return {{ hasMeta: boolean, searchId: string, origin: string, originLabel: string, coreFormula: string,
 *   finalFormula: string, queryTranslation: string, searchModel: string, searchEffort: string,
 *   totalCount: number, omittedCount: number, searchParams: object|null, databaseSheet: string }}
 */
function restorePubMedOutputMeta(ss, meta, papers) {
  const restored = {
    hasMeta: false,
    searchId: "",
    origin: "search",
    originLabel: "",
    coreFormula: "",
    finalFormula: "",
    queryTranslation: "",
    searchModel: "",
    searchEffort: "",
    totalCount: papers.length,
    omittedCount: 0,
    searchParams: null,
    databaseSheet: "",
  };
  const metaMatches =
    meta &&
    meta.count === papers.length &&
    String(meta.firstPmid || "") === String(papers[0].PMID || "");
  if (!metaMatches) return restored;

  restored.databaseSheet = meta.databaseSheet ? String(meta.databaseSheet) : "";
  restored.searchId = meta.searchId ? String(meta.searchId).trim() : "";
  restored.origin = meta.origin ? String(meta.origin).trim() : "search";
  restored.originLabel = meta.originLabel ? String(meta.originLabel).trim() : "";

  const histEntry = restored.searchId
    ? findSearchHistoryById(ss, restored.searchId)
    : null;
  if (histEntry) {
    applySearchHistoryToRestoredMeta(restored, histEntry, papers.length);
  } else if (restored.origin !== "search") {
    restored.hasMeta = true;
  } else if (meta.keyword) {
    restored.hasMeta = true;
    restored.searchParams = buildRestoredSearchParams(
      {
        keyword: String(meta.keyword),
        author: "",
        yearRange: "",
        paperType: "",
        fullTextFree: "",
      },
      "relevance",
    );
  }
  return restored;
}

/**
 * [ヘルパー] 復元した保存先 DB シートに、PubMed_Output の論文のうち保存済みのものがあれば PMID を返す
 * @param {Spreadsheet} ss
 * @param {string} databaseSheet - 復元した保存先 DB シート名（空またはシステムシートなら照合しない）
 * @param {Array<object>} papers
 * @return {Array<string>}
 */
function collectSavedPmidsForPubMedOutput(ss, databaseSheet, papers) {
  if (!databaseSheet || isSystemSheetName(databaseSheet)) return [];
  const targetDbSheet = ss.getSheetByName(databaseSheet);
  if (!targetDbSheet) return [];
  return filterSavedPmidsForPapers(papers, collectDatabasePmids(targetDbSheet));
}

/**
 * [UI呼び出し用] 一時保管シート（PubMed_Output）に保存されている検索結果を読み込む
 * 軽量な LAST_SEARCH_META の searchId から Search_History を参照し、
 * 中核検索式・合成最終式・QueryTranslation・検索モデル・総ヒット数・全フィルタ条件を完全復元する。
 *
 * @return {object} 処理結果
 */
function loadPubMedOutputSheet() {
  Logger.log("loadPubMedOutputSheet 開始");
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const pubmedSheet = ss.getSheetByName(SHEET_NAMES.OUTPUT);

    // シートが無いのは「一時保管データが無い」状態として扱う（次の検索の確定時に自動作成される）
    if (!pubmedSheet) {
      return {
        success: true,
        data: buildEmptyPubMedOutputData(),
        message:
          "一時保管シート（PubMed_Output）がまだありません。次に検索結果を取得したときに自動で作成されます。",
      };
    }

    const papers = readPubMedOutputPapers(ss, pubmedSheet);
    if (papers.length === 0) {
      return {
        success: true,
        data: buildEmptyPubMedOutputData(),
        message:
          "一時保管シート（PubMed_Output）に保存されている検索結果はありません。",
      };
    }

    const restored = restorePubMedOutputMeta(ss, loadLastSearchMeta(), papers);
    const savedPmids = collectSavedPmidsForPubMedOutput(
      ss,
      restored.databaseSheet,
      papers,
    );

    Logger.log(
      "loadPubMedOutputSheet 完了: " +
        papers.length +
        "件 (メタデータ復元=" +
        restored.hasMeta +
        ", origin=" +
        restored.origin +
        ", searchId=" +
        (restored.searchId || "なし") +
        ", 保存済み一致=" +
        savedPmids.length +
        "件)",
    );
    return {
      success: true,
      data: {
        papers: papers,
        searchId: restored.searchId,
        origin: restored.origin,
        originLabel: restored.originLabel,
        coreFormula: restored.coreFormula,
        finalFormula: restored.finalFormula,
        formula: restored.finalFormula || restored.coreFormula,
        queryTranslation: restored.queryTranslation,
        searchModel: restored.searchModel,
        searchEffort: restored.searchEffort,
        totalCount: restored.totalCount,
        omittedCount: restored.omittedCount,
        searchParams: restored.searchParams,
        databaseSheet: restored.databaseSheet,
        hasMeta: restored.hasMeta,
        savedPmids: savedPmids,
      },
      message: "",
    };
  } catch (err) {
    Logger.log(
      "loadPubMedOutputSheetでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message:
        "一時保管シートの読み込み中にサーバー側でエラーが発生しました: " +
        err.message,
    };
  }
}
