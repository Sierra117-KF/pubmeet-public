// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_db_history.js
 * 責務: 検索履歴シート（Search_History）のイベント追記型ログ（SearchID の発行・シートの用意・追記・検索・一覧）
 * 依存: js_config.js, js_utils.js
 */

/**
 * 一意な検索履歴 ID（SearchID）を発行する
 * 例: "S-20261207-124850-a1b2"
 * @param {string} [timeZone="Asia/Tokyo"]
 * @return {string}
 */
function generateSearchId(timeZone) {
  const tz = timeZone || "Asia/Tokyo";
  const stamp = normalizeSheetDateString(new Date(), tz, "yyyy-MM-dd HH:mm:ss")
    .replace(/[-:\s]/g, "")
    .replace(/^(\d{8})(\d{6}).*$/, "$1-$2");
  const rand = Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, "0");
  return `S-${stamp || Date.now()}-${rand}`;
}

/**
 * Search_History シートを取得する。無ければ自動作成してヘッダーを書き込む。
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Spreadsheet} ss
 * @return {Sheet}
 */
function ensureSearchHistorySheet(ss) {
  let sheet = ss.getSheetByName(SHEET_NAMES.HISTORY);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAMES.HISTORY);
    Logger.log("検索履歴シート「" + SHEET_NAMES.HISTORY + "」を自動作成しました。");
  }
  const maxCols =
    typeof sheet.getMaxColumns === "function"
      ? sheet.getMaxColumns()
      : SEARCH_HISTORY_COLUMN_COUNT;
  if (
    maxCols < SEARCH_HISTORY_COLUMN_COUNT &&
    typeof sheet.insertColumnsAfter === "function"
  ) {
    sheet.insertColumnsAfter(maxCols, SEARCH_HISTORY_COLUMN_COUNT - maxCols);
  }
  if (sheet.getLastRow() === 0) {
    const headers = SEARCH_HISTORY_COLUMNS.map(function (c) {
      return c.header;
    });
    const headerRange = sheet.getRange(1, 1, 1, SEARCH_HISTORY_COLUMN_COUNT);
    headerRange.setValues([headers]);
    if (typeof headerRange.setFontWeight === "function") {
      headerRange.setFontWeight("bold");
    }
    if (typeof headerRange.setBackground === "function") {
      headerRange.setBackground("#f3f3f3");
    }
  }
  return sheet;
}

/**
 * Search_History シートへイベント 1 行（eventType = "search" または "save"）を追記する
 * 呼び出し元はすでに withDocumentLock() 内にあること（ロックのネストを防ぐ）。
 * 自由入力テキストは sanitizeSheetTextCell() で数式化を防ぎ、日時列はテキスト書式 "@" で書き込む。
 *
 * @param {Spreadsheet} ss
 * @param {object} eventData
 * @return {string} 書き込んだ SearchID
 */
function appendSearchHistoryEventUnlocked(ss, eventData) {
  if (!ss || !eventData || typeof eventData !== "object") return "";
  const tz = getSpreadsheetTimeZoneSafe(ss);
  const sheet = ensureSearchHistorySheet(ss);
  const searchId = eventData.searchId
    ? String(eventData.searchId).trim()
    : generateSearchId(tz);
  const executedAt = normalizeSheetDateString(
    eventData.executedAt || new Date(),
    tz,
    "yyyy-MM-dd HH:mm:ss",
  );

  const rowValues = SEARCH_HISTORY_COLUMNS.map(function (col) {
    if (col.key === "searchId") return sanitizeSheetTextCell(searchId);
    if (col.key === "executedAt") return executedAt;
    const raw = eventData[col.key];
    if (raw === undefined || raw === null || raw === "") return "";
    if (col.isNumber) {
      const n = Number(raw);
      return isNaN(n) ? "" : n;
    }
    return sanitizeSheetTextCell(String(raw));
  });

  const nextRow = Math.max(2, sheet.getLastRow() + 1);
  const maxRows =
    typeof sheet.getMaxRows === "function" ? sheet.getMaxRows() : nextRow;
  if (nextRow > maxRows && typeof sheet.insertRowsAfter === "function") {
    sheet.insertRowsAfter(maxRows, nextRow - maxRows);
  }

  // 数値列以外のすべての文字列・日時列にテキスト書式 "@" を適用し、
  // スプレッドシートによる自動型変換（例: "1-2" や日時の Date 化）を防ぐ。
  // 連続する非数値列を範囲ごとにまとめて呼び出し回数を抑える。
  let textStart = -1;
  for (let i = 0; i <= SEARCH_HISTORY_COLUMNS.length; i++) {
    const isTextCol =
      i < SEARCH_HISTORY_COLUMNS.length && !SEARCH_HISTORY_COLUMNS[i].isNumber;
    if (isTextCol && textStart === -1) {
      textStart = i;
    } else if (!isTextCol && textStart !== -1) {
      const textRange = sheet.getRange(
        nextRow,
        textStart + 1,
        1,
        i - textStart,
      );
      if (typeof textRange.setNumberFormat === "function") {
        textRange.setNumberFormat("@");
      }
      textStart = -1;
    }
  }
  sheet.getRange(nextRow, 1, 1, SEARCH_HISTORY_COLUMN_COUNT).setValues([rowValues]);
  return searchId;
}

/**
 * Search_History の 1 行配列をプレーンオブジェクトへ変換する
 * @param {Array<any>} row
 * @param {string} tz
 * @return {object}
 */
function parseSearchHistoryRow(row, tz) {
  const obj = {};
  SEARCH_HISTORY_COLUMNS.forEach(function (col, idx) {
    const raw = idx < row.length ? row[idx] : "";
    if (col.isDateTime) {
      obj[col.key] = normalizeSheetDateString(raw, tz, "yyyy-MM-dd HH:mm:ss");
    } else if (col.isNumber) {
      if (raw === "" || raw === null || raw === undefined) {
        obj[col.key] = null;
      } else {
        const n = Number(raw);
        obj[col.key] = isNaN(n) ? null : n;
      }
    } else {
      obj[col.key] =
        raw === null || raw === undefined
          ? ""
          : String(serializeSheetCellValue(raw));
    }
  });
  return obj;
}

/**
 * SearchID で Search_History の該当 search イベント行を検索する（loadPubMedOutputSheet 復元用）
 * @param {Spreadsheet} ss
 * @param {string} searchId
 * @return {object|null}
 */
function findSearchHistoryById(ss, searchId) {
  const targetId = String(searchId || "").trim();
  if (!ss || !targetId) return null;
  try {
    const sheet = ss.getSheetByName(SHEET_NAMES.HISTORY);
    if (!sheet) return null;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return null;
    const maxCols =
      typeof sheet.getMaxColumns === "function"
        ? Math.min(SEARCH_HISTORY_COLUMN_COUNT, sheet.getMaxColumns())
        : SEARCH_HISTORY_COLUMN_COUNT;
    const tz = getSpreadsheetTimeZoneSafe(ss);
    const values = sheet.getRange(2, 1, lastRow - 1, maxCols).getValues();
    // 新しい履歴ほど末尾にあるため逆順走査する
    for (let i = values.length - 1; i >= 0; i--) {
      const row = values[i];
      const rowId = String(row[SEARCH_HISTORY_COL.SEARCH_ID - 1] || "").trim();
      const eventType = String(
        row[SEARCH_HISTORY_COL.EVENT_TYPE - 1] || "",
      ).trim();
      if (rowId === targetId && eventType === "search") {
        return parseSearchHistoryRow(row, tz);
      }
    }
    return null;
  } catch (err) {
    Logger.log("findSearchHistoryById でエラー: " + err);
    return null;
  }
}

/**
 * [UI呼び出し用] 検索履歴（Search_History）を SearchID 単位にグループ化して新しい順で返す
 * @param {object} [params]
 * @param {number} [params.limit=100] - 返す最大 SearchID 数
 * @return {object} { success: boolean, data?: { entries: Array<object> }, message?: string }
 */
function getSearchHistory(params) {
  const safeParams = params || {};
  const parsedLimit = parseInt(safeParams.limit, 10);
  const limit =
    !isNaN(parsedLimit) && parsedLimit > 0 ? Math.min(500, parsedLimit) : 100;

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(SHEET_NAMES.HISTORY);
    if (!sheet) {
      return { success: true, data: { entries: [] } };
    }
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) {
      return { success: true, data: { entries: [] } };
    }

    const tz = getSpreadsheetTimeZoneSafe(ss);
    const maxCols =
      typeof sheet.getMaxColumns === "function"
        ? Math.min(SEARCH_HISTORY_COLUMN_COUNT, sheet.getMaxColumns())
        : SEARCH_HISTORY_COLUMN_COUNT;
    const values = sheet.getRange(2, 1, lastRow - 1, maxCols).getValues();

    const byId = {};
    const orderedIds = [];

    for (let i = 0; i < values.length; i++) {
      const parsed = parseSearchHistoryRow(values[i], tz);
      const id = String(parsed.searchId || "").trim();
      if (!id) continue;

      if (!byId[id]) {
        byId[id] = {
          searchId: id,
          executedAt: parsed.executedAt || "",
          databaseSheet: parsed.databaseSheet || "",
          origin: parsed.origin || "search",
          originLabel: parsed.originLabel || "",
          keyword: parsed.keyword || "",
          author: parsed.author || "",
          yearRange: parsed.yearRange || "",
          paperType: parsed.paperType || "",
          fullTextFree: parsed.fullTextFree || "",
          sort: parsed.sort || "relevance",
          coreFormula: parsed.coreFormula || "",
          finalFormula: parsed.finalFormula || "",
          queryTranslation: parsed.queryTranslation || "",
          totalCount: parsed.totalCount,
          fetchedCount: parsed.fetchedCount,
          omittedCount: parsed.omittedCount,
          searchModel: parsed.searchModel || "",
          searchEffort: parsed.searchEffort || "",
          promptVersion: parsed.promptVersion || "",
          saves: [],
        };
        orderedIds.push(id);
      }

      if (parsed.eventType === "search") {
        const entry = byId[id];
        entry.executedAt = parsed.executedAt || entry.executedAt;
        entry.databaseSheet = parsed.databaseSheet || entry.databaseSheet;
        entry.origin = parsed.origin || entry.origin;
        entry.originLabel = parsed.originLabel || entry.originLabel;
        entry.keyword = parsed.keyword;
        entry.author = parsed.author;
        entry.yearRange = parsed.yearRange;
        entry.paperType = parsed.paperType;
        entry.fullTextFree = parsed.fullTextFree;
        entry.sort = parsed.sort || "relevance";
        entry.coreFormula = parsed.coreFormula;
        entry.finalFormula = parsed.finalFormula;
        entry.queryTranslation = parsed.queryTranslation;
        entry.totalCount = parsed.totalCount;
        entry.fetchedCount = parsed.fetchedCount;
        entry.omittedCount = parsed.omittedCount;
        entry.searchModel = parsed.searchModel;
        entry.searchEffort = parsed.searchEffort;
        entry.promptVersion = parsed.promptVersion;
      } else if (parsed.eventType === "save") {
        byId[id].saves.push({
          executedAt: parsed.executedAt || "",
          databaseSheet: parsed.databaseSheet || "",
          savedCount:
            typeof parsed.savedCount === "number" ? parsed.savedCount : 0,
          duplicateCount:
            typeof parsed.duplicateCount === "number"
              ? parsed.duplicateCount
              : 0,
        });
      }
    }

    // 新しい順（末尾から）で最大 limit 件を返す
    const entries = orderedIds
      .reverse()
      .slice(0, limit)
      .map(function (id) {
        return byId[id];
      });

    return {
      success: true,
      data: { entries: entries },
    };
  } catch (err) {
    Logger.log("getSearchHistoryでエラー: " + err + "\nStack: " + err.stack);
    return {
      success: false,
      message: "検索履歴の読み込み中にエラーが発生しました: " + err.message,
    };
  }
}
