// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_db.js
 * 責務: データベースシートの基本操作（最終データ行・保存済み PMID の照合・行の照合）、
 *   後方互換な拡張列（PM_*）の読み書き基盤、DB シートの一覧・読み込み・作成・削除・複製・名前変更
 * 依存: js_config.js, js_utils.js
 * 関連: 論文行の保存・削除・コピー/移動は js_db_papers.js、翻訳は js_db_translation.js、
 *   撤回情報の最新化・引用書誌の取得は js_db_enrichment.js、Search_History は js_db_history.js
 */

/**
 * データベースシートで、B列（Title）が入っている最後の行番号を返す
 * データ行は「B列が空でない行」と定義する。途中に空行があっても、その先の行も数える。
 * A列には空行にも連番が入っていることがあるため、getLastRow() だけでは判定しない。
 * @param {Sheet} dbSheet - 対象のシートオブジェクト
 * @return {number} 最後のデータ行の行番号。データが無ければ 1（ヘッダー行）
 */
function getDbLastDataRow(dbSheet) {
  const lastRow = dbSheet.getLastRow();
  if (lastRow < 2) return 1;
  const titles = dbSheet
    .getRange(2, DB_COL.TITLE, lastRow - 1, 1)
    .getValues();
  for (let i = titles.length - 1; i >= 0; i--) {
    if (String(titles[i][0]).trim() !== "") return i + 2;
  }
  return 1;
}

/**
 * データベースシートの G 列（PubMed URL）だけを読み取り、保存済み PMID の Set を返す
 * @param {Sheet|null} dbSheet - 対象のデータベースシート
 * @return {Set<string>} 保存済み PMID の集合
 */
function collectDatabasePmids(dbSheet) {
  const savedSet = new Set();
  if (!dbSheet) return savedSet;
  const lastDataRow = getDbLastDataRow(dbSheet);
  if (lastDataRow < 2) return savedSet;
  const maxCols =
    typeof dbSheet.getMaxColumns === "function"
      ? dbSheet.getMaxColumns()
      : DB_COL.PUBMED_URL;
  if (maxCols < DB_COL.PUBMED_URL) return savedSet;
  const urlValues = dbSheet
    .getRange(2, DB_COL.PUBMED_URL, lastDataRow - 1, 1)
    .getValues();
  for (let i = 0; i < urlValues.length; i++) {
    const pmid = extractPmidFromUrl(urlValues[i][0]);
    if (pmid) savedSet.add(pmid);
  }
  return savedSet;
}

/**
 * 論文配列に含まれる PMID のうち、savedPmidSet に存在するものを重複なし配列で返す
 * @param {Array<object>} papers
 * @param {Set<string>} savedPmidSet
 * @return {Array<string>}
 */
function filterSavedPmidsForPapers(papers, savedPmidSet) {
  if (!Array.isArray(papers) || !savedPmidSet || savedPmidSet.size === 0) {
    return [];
  }
  const matched = [];
  const seen = new Set();
  for (let i = 0; i < papers.length; i++) {
    const p = papers[i];
    if (!p) continue;
    const pmid = p.PMID
      ? String(p.PMID).trim()
      : extractPmidFromUrl(p["PubMed URL"]);
    if (pmid && savedPmidSet.has(pmid) && !seen.has(pmid)) {
      seen.add(pmid);
      matched.push(pmid);
    }
  }
  return matched;
}

/**
 * 削除対象行番号（1 始まり）の配列を、後ろから一括 deleteRows できる連続区間にまとめる
 * 例: [3, 4, 5, 8, 10, 11] -> [{ startRow: 10, count: 2 }, { startRow: 8, count: 1 }, { startRow: 3, count: 3 }]
 * @param {Array<number>} rowNumbers
 * @return {Array<{startRow: number, count: number}>}
 */
function groupConsecutiveRowsDesc(rowNumbers) {
  const uniqueAsc = Array.from(
    new Set(
      (rowNumbers || [])
        .map(function (r) {
          return parseInt(r, 10);
        })
        .filter(function (r) {
          return !isNaN(r) && r >= 2;
        }),
    ),
  ).sort(function (a, b) {
    return a - b;
  });

  if (uniqueAsc.length === 0) return [];
  const groups = [];
  let startRow = uniqueAsc[0];
  let prevRow = uniqueAsc[0];
  for (let i = 1; i < uniqueAsc.length; i++) {
    if (uniqueAsc[i] === prevRow + 1) {
      prevRow = uniqueAsc[i];
    } else {
      groups.push({ startRow: startRow, count: prevRow - startRow + 1 });
      startRow = uniqueAsc[i];
      prevRow = uniqueAsc[i];
    }
  }
  groups.push({ startRow: startRow, count: prevRow - startRow + 1 });
  return groups.reverse();
}

/**
 * DB シートデータ行配列（2 行目が index 0）から targets に一致する行の 0 始まり添字一覧を返す
 * 照合規則: PMID が指定されていれば G 列の PMID（同一 PMID 複数行時は No. 一致を優先）、
 * PMID が無い手動登録行は No. と Title の両方一致で照合する。
 * @param {Array<Array<any>>} dbValues - getRange(2, 1, rows, cols).getValues()
 * @param {Array<{pmid?: string, no?: string|number, title?: string}>} targets
 * @return {{ matchedIndices: Array<number>, notFoundCount: number, pairs: Array<{targetIndex: number, rowIndex: number}> }}
 *   pairs は「targets の何番目が dbValues の何行目（0 始まり）に一致したか」の対応（一致したものだけ、targets の順）
 */
function findMatchingDbRowIndices(dbValues, targets) {
  const used = new Set();
  const matchedIndices = [];
  const pairs = [];
  let notFoundCount = 0;

  // データ行のメタ情報を事前抽出
  const rowMeta = dbValues.map(function (row, idx) {
    const title = String(row[DB_COL.TITLE - 1] || "").trim();
    if (!title) return null;
    const rawNo = row[DB_COL.NO - 1];
    const noStr =
      rawNo !== "" && rawNo !== null && rawNo !== undefined
        ? String(rawNo).trim()
        : String(idx + 1);
    const pmid = extractPmidFromUrl(row[DB_COL.PUBMED_URL - 1]);
    return { idx: idx, pmid: pmid, noStr: noStr, title: title };
  });

  (targets || []).forEach(function (target, targetIndex) {
    if (!target || typeof target !== "object") {
      notFoundCount++;
      return;
    }
    const targetPmid = target.pmid
      ? String(target.pmid).trim()
      : extractPmidFromUrl(target.pubmedUrl);
    const targetNo =
      target.no !== undefined && target.no !== null
        ? String(target.no).trim()
        : "";
    const targetTitle = target.title ? String(target.title).trim() : "";

    let foundIdx = -1;
    if (targetPmid) {
      // まず PMID + No. 一致を優先
      if (targetNo) {
        for (let i = 0; i < rowMeta.length; i++) {
          const m = rowMeta[i];
          if (
            m &&
            !used.has(m.idx) &&
            m.pmid === targetPmid &&
            m.noStr === targetNo
          ) {
            foundIdx = m.idx;
            break;
          }
        }
      }
      // 見つからなければ PMID 単体一致
      if (foundIdx === -1) {
        for (let i = 0; i < rowMeta.length; i++) {
          const m = rowMeta[i];
          if (m && !used.has(m.idx) && m.pmid === targetPmid) {
            foundIdx = m.idx;
            break;
          }
        }
      }
    } else if (targetNo && targetTitle) {
      for (let i = 0; i < rowMeta.length; i++) {
        const m = rowMeta[i];
        if (
          m &&
          !used.has(m.idx) &&
          m.noStr === targetNo &&
          m.title === targetTitle
        ) {
          foundIdx = m.idx;
          break;
        }
      }
    }

    if (foundIdx !== -1) {
      used.add(foundIdx);
      matchedIndices.push(foundIdx);
      pairs.push({ targetIndex: targetIndex, rowIndex: foundIdx });
    } else {
      notFoundCount++;
    }
  });

  return {
    matchedIndices: matchedIndices,
    notFoundCount: notFoundCount,
    pairs: pairs,
  };
}

/**
 * 拡張列マップから最大の列番号を返す（空マップなら 0）
 * @param {Object<string, number>} extraColMap
 * @return {number}
 */
function getMaxExtraColumnIndex(extraColMap) {
  let maxCol = 0;
  if (!extraColMap) return 0;
  Object.keys(extraColMap).forEach(function (id) {
    const col = extraColMap[id];
    if (typeof col === "number" && col > maxCol) maxCol = col;
  });
  return maxCol;
}

/**
 * シートの baseColCount + 1 列目以降から EXTRA_COLUMNS に一致するヘッダーの列番号マップを返す
 * 既存 10 列のみの DB シートや 9 列のみの PubMed_Output に対してはシートを変更せず空オブジェクトを返す。
 * ユーザー独自列（PM_ 以外）は無視する。
 *
 * @param {Sheet} sheet - 対象シート
 * @param {number} baseColCount - 基本列数（DB は DB_COLUMN_COUNT=10、PubMed_Output は OUTPUT_COLUMN_COUNT=9）
 * @return {Object<string, number>} EXTRA_COLUMNS の id → 列番号（1 始まり）のマップ
 */
function resolveExtraColumnMap(sheet, baseColCount) {
  const map = {};
  if (!sheet || typeof baseColCount !== "number" || baseColCount < 1) return map;

  const lastCol =
    typeof sheet.getLastColumn === "function" ? sheet.getLastColumn() : 0;
  if (lastCol <= baseColCount) return map;

  const maxCols =
    typeof sheet.getMaxColumns === "function" ? sheet.getMaxColumns() : lastCol;
  const scanEnd = Math.min(lastCol, maxCols);
  if (scanEnd <= baseColCount) return map;

  const headers = sheet
    .getRange(1, baseColCount + 1, 1, scanEnd - baseColCount)
    .getValues()[0];
  const headerToId = {};
  EXTRA_COLUMNS.forEach(function (col) {
    headerToId[col.header.toLowerCase()] = col.id;
  });

  for (let i = 0; i < headers.length; i++) {
    const normalized = String(headers[i] || "").trim().toLowerCase();
    if (!normalized) continue;
    const id = headerToId[normalized];
    if (id && !map[id]) {
      map[id] = baseColCount + 1 + i;
    }
  }
  return map;
}

/**
 * 必要な拡張列がシートに無ければ末尾へ自動追加し、ヘッダーを書き込んで列番号マップを返す
 * ユーザー独自列が既に存在する場合はその右後ろへ追加し、既存列を上書きしない。
 * 呼び出し元は必ず withDocumentLock() 内で実行すること。
 *
 * @param {Sheet} sheet - 対象シート
 * @param {Array<string>} [colIds=EXTRA_COLUMN_IDS] - 確保する EXTRA_COLUMNS の id 配列
 * @param {number} [baseColCount=DB_COLUMN_COUNT] - 基本列数
 * @return {Object<string, number>} EXTRA_COLUMNS の id → 列番号（1 始まり）のマップ
 */
function ensureExtraColumns(sheet, colIds, baseColCount) {
  const base =
    typeof baseColCount === "number" && baseColCount > 0
      ? baseColCount
      : DB_COLUMN_COUNT;
  const targetIds =
    Array.isArray(colIds) && colIds.length > 0 ? colIds : EXTRA_COLUMN_IDS;
  const colMap = resolveExtraColumnMap(sheet, base);
  if (!sheet) return colMap;

  const missingCols = EXTRA_COLUMNS.filter(function (col) {
    return targetIds.indexOf(col.id) !== -1 && !colMap[col.id];
  });
  if (missingCols.length === 0) return colMap;

  const lastCol =
    typeof sheet.getLastColumn === "function" ? sheet.getLastColumn() : base;
  const startCol = Math.max(base, lastCol) + 1;
  const neededLastCol = startCol + missingCols.length - 1;
  const maxCols =
    typeof sheet.getMaxColumns === "function"
      ? sheet.getMaxColumns()
      : neededLastCol;

  if (
    neededLastCol > maxCols &&
    typeof sheet.insertColumnsAfter === "function"
  ) {
    sheet.insertColumnsAfter(maxCols, neededLastCol - maxCols);
  }

  const headerValues = missingCols.map(function (col) {
    return col.header;
  });
  const headerRange = sheet.getRange(1, startCol, 1, missingCols.length);
  headerRange.setValues([headerValues]);
  if (typeof headerRange.setFontWeight === "function") {
    headerRange.setFontWeight("bold");
  }
  if (typeof headerRange.setBackground === "function") {
    headerRange.setBackground("#f3f3f3");
  }

  missingCols.forEach(function (col, i) {
    colMap[col.id] = startCol + i;
  });
  Logger.log(
    `シート「${sheet.getName()}」へ拡張列を追加しました: ${headerValues.join(", ")}`,
  );
  return colMap;
}

/**
 * シート行配列（1 列目が index 0）から EXTRA_COLUMNS の値を読み出す
 * @param {Array<any>} row - 1 行分のセル値配列
 * @param {Object<string, number>} extraColMap - resolveExtraColumnMap() の結果
 * @param {string} [timeZone="Asia/Tokyo"] - 日付正規化に使うタイムゾーン
 * @return {Object<string, string>} EXTRA_COLUMNS の key → 値（存在しない列は ""）
 */
function extractExtraValuesFromRow(row, extraColMap, timeZone) {
  const result = {};
  const map = extraColMap || {};
  EXTRA_COLUMNS.forEach(function (col) {
    const colNum = map[col.id];
    if (!colNum || colNum - 1 >= row.length) {
      result[col.key] = "";
      return;
    }
    const raw = row[colNum - 1];
    if (col.isDate) {
      result[col.key] = normalizeSheetDateString(raw, timeZone, "yyyy-MM-dd");
    } else if (raw === null || raw === undefined) {
      result[col.key] = "";
    } else {
      result[col.key] = String(serializeSheetCellValue(raw));
    }
  });
  return result;
}

/**
 * 論文または拡張列オブジェクト配列の中に、非空の拡張列値が 1 つでもあるかを判定する
 * @param {Array<object>} rowsExtraList
 * @return {boolean}
 */
function hasAnyExtraColumnValues(rowsExtraList) {
  if (!Array.isArray(rowsExtraList) || rowsExtraList.length === 0) return false;
  for (let i = 0; i < rowsExtraList.length; i++) {
    const obj = rowsExtraList[i];
    if (!obj || typeof obj !== "object") continue;
    for (let j = 0; j < EXTRA_COLUMNS.length; j++) {
      const val = obj[EXTRA_COLUMNS[j].key];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        return true;
      }
    }
  }
  return false;
}

/**
 * 指定行範囲の拡張列へ値を一括書き込みする（日付列はテキスト書式 "@"、テキスト列は数式防御を適用）
 * 行オブジェクトがキーを持たないセルは今の値のまま残す（どの行もキーを持たない列には触れない）。撤回情報の最新化のように
 * 一部の列だけを渡す呼び出しで、ほかの列（PM_AbstractJa の訳など）を空で上書きしないため。
 * キーはあるが値が null / undefined のセルには "" を書く。
 * @param {Sheet} sheet - 書き込み先シート
 * @param {number} startRow - 書き込み開始行（1 始まり）
 * @param {Array<object>} rowsExtraList - 各行の拡張列値オブジェクト（書き込む列の key を持つ）
 * @param {Object<string, number>} extraColMap - ensureExtraColumns() / resolveExtraColumnMap() の結果
 * @param {string} [timeZone="Asia/Tokyo"] - 日付正規化用タイムゾーン
 */
function writeExtraColumnsForRows(
  sheet,
  startRow,
  rowsExtraList,
  extraColMap,
  timeZone,
) {
  if (
    !sheet ||
    !Array.isArray(rowsExtraList) ||
    rowsExtraList.length === 0 ||
    !extraColMap
  ) {
    return;
  }
  const hasKey = function (obj, key) {
    return (
      !!obj &&
      typeof obj === "object" &&
      Object.prototype.hasOwnProperty.call(obj, key)
    );
  };
  EXTRA_COLUMNS.forEach(function (col) {
    const colNum = extraColMap[col.id];
    if (!colNum) return;
    // キーを持つ連続行区間だけを書き込む（キーを持たないセルには触れない。
    // getValues→setValues で既存セルを書き戻すと、テキスト列の数式化防御 ' が外れたり日付セル書式を壊す恐れがあるため）
    let i = 0;
    while (i < rowsExtraList.length) {
      if (!hasKey(rowsExtraList[i], col.key)) {
        i++;
        continue;
      }
      const segStart = startRow + i;
      const segValues = [];
      while (i < rowsExtraList.length && hasKey(rowsExtraList[i], col.key)) {
        const obj = rowsExtraList[i];
        const raw =
          obj[col.key] !== undefined && obj[col.key] !== null
            ? obj[col.key]
            : "";
        if (col.isDate) {
          segValues.push([normalizeSheetDateString(raw, timeZone, "yyyy-MM-dd")]);
        } else {
          segValues.push([sanitizeSheetTextCell(String(raw))]);
        }
        i++;
      }
      const range = sheet.getRange(segStart, colNum, segValues.length, 1);
      if (col.isDate && typeof range.setNumberFormat === "function") {
        range.setNumberFormat("@");
      }
      range.setValues(segValues);
    }
  });
}

/**
 * [ヘルパー] loadDatabaseSheet の offset / limit を整える
 * offset か limit のどちらかが指定されたらチャンクモードにする。
 * @param {object} safeParams - loadDatabaseSheet の params
 * @return {{ isChunked: boolean, offset: number, limit: number }}
 *   offset は 0 以上の整数（不正な値・負の数は 0）、limit は 1〜DB_LOAD_CHUNK_SIZE（不正な値・未指定は DB_LOAD_CHUNK_SIZE）
 */
function resolveDatabaseLoadChunk(safeParams) {
  const isGiven = function (v) {
    return v !== undefined && v !== null && v !== "";
  };
  const isChunked = isGiven(safeParams.offset) || isGiven(safeParams.limit);
  const rawOffset = Math.floor(Number(safeParams.offset));
  const offset = isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const rawLimit = Math.floor(Number(safeParams.limit));
  const limit =
    isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, DB_LOAD_CHUNK_SIZE)
      : DB_LOAD_CHUNK_SIZE;
  return { isChunked: isChunked, offset: offset, limit: limit };
}

/**
 * [UI呼び出し用] 指定されたデータベースシートの内容を読み込む
 * @param {object} params - UIからのパラメータ
 * @param {string} params.databaseSheet - 読み込むデータベースシート名
 * @param {number} [params.offset] - チャンク読み込みの開始位置（実データ行の 0 始まりの添字）。
 *   offset か limit のどちらかを指定するとチャンクモードになる。不正な値・負の数は 0
 * @param {number} [params.limit] - チャンクの件数。1〜DB_LOAD_CHUNK_SIZE に収める（不正な値・未指定は DB_LOAD_CHUNK_SIZE）
 * @return {object} 処理結果
 *   { success: boolean, data?: { papers: Array<object>, totalCount: number, offset: number,
 *     limit: number, nextOffset: number, hasMore: boolean }, message?: string }
 *
 * - 件数は実データの行（B 列の Title が空でない行）で数える。DB_MAX_PAPERS を超えるシートは
 *   チャンクモードかどうかに関係なく読み込みを止め、{ success: false, message } を返す
 * - offset も limit も指定しないときは全件（DB_MAX_PAPERS 件以内）を返す（サーバー内部・テスト用）
 */
function loadDatabaseSheet(params) {
  const safeParams = params || {};
  const dbSheetName = safeParams.databaseSheet
    ? String(safeParams.databaseSheet).trim()
    : "";

  if (!dbSheetName) {
    return {
      success: false,
      message: "読み込むデータベースシート名が指定されていません。",
    };
  }

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const dbSheet = ss.getSheetByName(dbSheetName);

    if (!dbSheet) {
      return {
        success: false,
        message:
          "指定されたデータベースシート「" +
          dbSheetName +
          "」が見つかりません。",
      };
    }

    const chunk = resolveDatabaseLoadChunk(safeParams);
    const lastRowWithData = getDbLastDataRow(dbSheet);
    if (lastRowWithData < 2) {
      return {
        success: true,
        data: {
          papers: [],
          totalCount: 0,
          offset: 0,
          limit: chunk.isChunked ? chunk.limit : 0,
          nextOffset: 0,
          hasMore: false,
        },
        message: "シートにデータがありません。",
      };
    }

    const tz = getSpreadsheetTimeZoneSafe(ss);
    const extraColMap = resolveExtraColumnMap(dbSheet, DB_COLUMN_COUNT);
    const readCols = Math.max(
      DB_COLUMN_COUNT,
      getMaxExtraColumnIndex(extraColMap),
    );
    const dataRange = dbSheet.getRange(
      2,
      1,
      lastRowWithData - 1,
      readCols,
    );
    const values = dataRange.getValues();

    // 途中の空行は飛ばす。No. の補いに使うため、取り出す前の添字（index）も一緒に持つ
    // （先に filter すると、空行より後ろの行の「行番号 - 1」がずれる）
    const dataRows = [];
    values.forEach((row, index) => {
      if (String(row[DB_COL.TITLE - 1]).trim() === "") return;
      dataRows.push({ index: index, row: row });
    });
    const totalCount = dataRows.length;

    if (totalCount > DB_MAX_PAPERS) {
      Logger.log(
        `loadDatabaseSheet: ${dbSheetName} は ${totalCount} 件で上限を超えるため読み込みを中止`,
      );
      return {
        success: false,
        message: `データベースシート「${dbSheetName}」には上限（${DB_MAX_PAPERS.toLocaleString()}件）を超える ${totalCount.toLocaleString()} 件の論文が保存されているため読み込みできません。スプレッドシート上で ${DB_MAX_PAPERS.toLocaleString()} 件以下に減らすか、別シートへ分割してください。`,
      };
    }

    const offset = chunk.isChunked ? Math.min(chunk.offset, totalCount) : 0;
    const end = chunk.isChunked ? offset + chunk.limit : totalCount;

    // No. は A 列の値を使い（保存時に採番した番号）、A 列が空のときだけ「行番号 - 1」で補う
    const papersData = dataRows.slice(offset, end).map((entry) => {
      const row = entry.row;
      // キー名は DB_COLUMNS の key（フロントの html_js_database* と html_js_paper_modal の showPaperDetails が参照する）
      // Date オブジェクトが混入すると google.script.run が失敗するため ISO 文字列へ変換する
      const paper = {};
      DB_COLUMNS.forEach((col, i) => {
        paper[col.key] = serializeSheetCellValue(row[i]);
      });
      Object.assign(paper, extractExtraValuesFromRow(row, extraColMap, tz));
      const rawNo = paper.No;
      paper.No = rawNo !== "" && rawNo !== null && rawNo !== undefined
        ? rawNo
        : entry.index + 1;
      return paper;
    });
    const nextOffset = offset + papersData.length;

    const rangeText =
      papersData.length > 0
        ? `全 ${totalCount} 件中 ${offset + 1}〜${nextOffset} 件目`
        : `全 ${totalCount} 件中 0 件（offset=${offset}）`;
    Logger.log(
      `${papersData.length}件のデータを ${dbSheetName} から読み込みました（${rangeText}）。`,
    );
    return {
      success: true,
      data: {
        papers: papersData,
        totalCount: totalCount,
        offset: offset,
        limit: chunk.isChunked ? chunk.limit : totalCount,
        nextOffset: nextOffset,
        hasMore: nextOffset < totalCount,
      },
    };
  } catch (err) {
    Logger.log("loadDatabaseSheetでエラー: " + err + "\nStack: " + err.stack);
    return {
      success: false,
      message:
        "データベース読み込み中にサーバー側でエラーが発生しました: " +
        err.message,
    };
  }
}

/**
 * [ヘルパー] シートをコピーして名前を付ける。名前変更に失敗した場合はコピー済みシートを削除する
 * @param {Spreadsheet} ss
 * @param {Sheet} sourceSheet
 * @param {string} newSheetName
 * @return {Sheet}
 */
function copySheetWithName(ss, sourceSheet, newSheetName) {
  const copied = sourceSheet.copyTo(ss);
  try {
    copied.setName(newSheetName);
    return copied;
  } catch (renameErr) {
    try {
      ss.deleteSheet(copied);
    } catch (cleanupErr) {
      Logger.log("失敗したコピーシートの削除に失敗: " + cleanupErr);
    }
    throw renameErr;
  }
}

/**
 * [UI呼び出し用] 新しいデータベースシートを作成する
 * Database_Template をコピーして作成（無ければ DB_COLUMNS のヘッダーで新規作成）
 * @param {object} params - UIからのパラメータ
 * @param {string} params.sheetName - 作成するシート名
 * @return {object} 処理結果 { success: boolean, message?: string, newSheetName?: string }
 */
function createNewDatabaseSheet(params) {
  const safeParams = params || {};
  const sheetName = safeParams.sheetName
    ? String(safeParams.sheetName).trim()
    : "";
  const validationError = validateNewSheetName(sheetName);
  if (validationError) {
    return { success: false, message: validationError };
  }

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      if (ss.getSheetByName(sheetName)) {
        return {
          success: false,
          message: `シート名「${sheetName}」は既に存在します。`,
        };
      }

      Logger.log(`新しいデータベースシートを作成します: ${sheetName}`);
      const templateSheet = ss.getSheetByName(SHEET_NAMES.TEMPLATE);
      let newSheet;

      if (templateSheet) {
        Logger.log("Database_Templateをコピーしてシートを作成します。");
        newSheet = copySheetWithName(ss, templateSheet, sheetName);
        const lastRow = newSheet.getLastRow();
        const maxCols =
          typeof newSheet.getMaxColumns === "function"
            ? newSheet.getMaxColumns()
            : DB_COLUMN_COUNT;
        if (lastRow >= 2 && maxCols >= 1) {
          newSheet.getRange(2, 1, lastRow - 1, maxCols).clearContent();
        }
      } else {
        Logger.log(
          "Database_Templateが見つからないため、新規シートを作成します。",
        );
        newSheet = ss.insertSheet(sheetName);
        const header = DB_COLUMNS.map((col) => col.header);
        const headerRange = newSheet.getRange(1, 1, 1, header.length);
        headerRange.setValues([header]);
        headerRange.setFontWeight("bold");
        headerRange.setBackground("#f3f3f3");

        // A 列（No.）は保存時に書き込むので、事前に連番を入れる必要は無い
      }

      newSheet.setColumnWidth(DB_COL.NO, 60);
      newSheet.setColumnWidth(DB_COL.TITLE, 300);
      newSheet.setColumnWidth(DB_COL.ABSTRACT, 400);

      Logger.log(`シート「${sheetName}」を作成しました。`);
      return {
        success: true,
        message: `データベースシート「${sheetName}」を新しく作成しました。`,
        newSheetName: sheetName,
      };
    });
  } catch (err) {
    Logger.log(`シート作成中にエラー (${sheetName}): ${err}`);
    let message = "シート作成中にエラーが発生しました。";
    if (err.message && err.message.includes("Duplicate sheet name")) {
      message = `シート名「${sheetName}」は既に存在します。`;
    } else if (err.message) {
      message += " " + err.message;
    }
    return { success: false, message: message };
  }
}

/**
 * [UI呼び出し用] スプレッドシート内のデータベースシートの名前一覧を取得する
 * @return {object} 処理結果 { success: boolean, data?: { sheetNames: Array<string> }, message?: string }
 */
function getDatabaseSheetNames() {
  try {
    Logger.log("データベースシート名一覧の取得を開始します。");
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const allSheets = ss.getSheets();
    const databaseSheetNames = [];

    const expectedHeaders = DB_COLUMNS.map((col) => col.header.toLowerCase());
    const optionalHeaders = DB_COLUMNS.filter((col) => col.optional).map(
      (col) => col.header.toLowerCase(),
    );

    allSheets.forEach((sheet) => {
      const sheetName = sheet.getName();
      if (isSystemSheetName(sheetName)) return;

      try {
        const maxRows = sheet.getMaxRows();
        const maxCols = sheet.getMaxColumns();
        if (maxRows < 1 || maxCols < DB_COLUMN_COUNT) {
          Logger.log(
            `シート「${sheetName}」は行数または列数が不足しています。`,
          );
          return;
        }
        // J 列（Search Word）は必須ヘッダーなので、データが入っている列が不足なら即スキップする
        if (
          typeof sheet.getLastRow === "function" &&
          sheet.getLastRow() < 1
        ) {
          return;
        }
        if (
          typeof sheet.getLastColumn === "function" &&
          sheet.getLastColumn() < DB_COLUMN_COUNT
        ) {
          return;
        }

        const headerValues = sheet
          .getRange(1, 1, 1, DB_COLUMN_COUNT)
          .getValues()[0];
        const normalizedHeaders = headerValues.map((header) =>
          String(header).toLowerCase().trim(),
        );

        let headerMatches = true;
        for (let i = 0; i < expectedHeaders.length; i++) {
          if (
            !optionalHeaders.includes(expectedHeaders[i]) ||
            normalizedHeaders[i]
          ) {
            if (normalizedHeaders[i] !== expectedHeaders[i]) {
              headerMatches = false;
              break;
            }
          }
        }

        if (headerMatches) {
          databaseSheetNames.push(sheetName);
          Logger.log(`データベースシートとして認識: ${sheetName}`);
        } else {
          Logger.log(
            `シート「${sheetName}」はヘッダーが一致しません: ${normalizedHeaders.join(", ")}`,
          );
        }
      } catch (readErr) {
        Logger.log(`シート「${sheetName}」の読み取り中にエラー: ${readErr}`);
      }
    });

    Logger.log(
      `取得したデータベースシート名: ${databaseSheetNames.join(", ")}`,
    );
    return { success: true, data: { sheetNames: databaseSheetNames.sort() } };
  } catch (err) {
    Logger.log("データベースシート名一覧取得中にエラー: " + err);
    return {
      success: false,
      message: "データベースシート一覧の取得中にエラーが発生しました。",
    };
  }
}

/**
 * [UI呼び出し用] 指定されたデータベースシートを削除する
 * @param {object} params - UIからのパラメータ
 * @param {string} params.sheetName - 削除するデータベースシート名
 * @return {object} 処理結果 { success: boolean, message?: string }
 */
function deleteDatabase(params) {
  const safeParams = params || {};
  const sheetName = safeParams.sheetName
    ? String(safeParams.sheetName).trim()
    : "";

  if (!sheetName) {
    return {
      success: false,
      message: "削除するシート名が指定されていません。",
    };
  }

  if (isSystemSheetName(sheetName)) {
    return {
      success: false,
      message: `「${sheetName}」はシステム用シートのため削除できません。`,
    };
  }

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      Logger.log(`データベースシート「${sheetName}」の削除を開始します。`);
      const sheet = ss.getSheetByName(sheetName);

      if (!sheet) {
        return {
          success: false,
          message: `シート「${sheetName}」が見つかりません。既に削除されている可能性があります。`,
        };
      }

      ss.deleteSheet(sheet);
      Logger.log(`シート「${sheetName}」を削除しました。`);
      return {
        success: true,
        message: `データベース「${sheetName}」を削除しました。`,
      };
    });
  } catch (err) {
    Logger.log(`シート「${sheetName}」削除中にエラー: ${err}`);
    let errorMessage = "シート削除中にエラーが発生しました。";
    if (err.message && err.message.includes("Cannot delete")) {
      errorMessage = `シート「${sheetName}」は保護されているか、システムにより削除が禁止されています。`;
    } else if (err.message) {
      errorMessage += " " + err.message;
    }
    return { success: false, message: errorMessage };
  }
}

/**
 * [UI呼び出し用] 既存のデータベースシートをコピーして新しいシートを作成する
 * @param {object} params - UIからのパラメータ
 * @param {string} params.sourceSheetName - コピー元のデータベースシート名
 * @param {string} params.newSheetName - 作成する新しいシート名
 * @return {object} 処理結果 { success: boolean, message?: string, newSheetName?: string }
 */
function copyDatabaseSheet(params) {
  const safeParams = params || {};
  const sourceSheetName = safeParams.sourceSheetName
    ? String(safeParams.sourceSheetName).trim()
    : "";
  const newSheetName = safeParams.newSheetName
    ? String(safeParams.newSheetName).trim()
    : "";

  if (!sourceSheetName || !newSheetName) {
    return {
      success: false,
      message: "コピー元シート名と新しいシート名の両方が必要です。",
    };
  }
  if (isSystemSheetName(sourceSheetName)) {
    return {
      success: false,
      message: `「${sourceSheetName}」はシステム用シートのためコピーできません。`,
    };
  }
  const validationError = validateNewSheetName(newSheetName);
  if (validationError) {
    return { success: false, message: validationError };
  }

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sourceSheet = ss.getSheetByName(sourceSheetName);
      const existingSheet = ss.getSheetByName(newSheetName);

      if (!sourceSheet) {
        return {
          success: false,
          message: `コピー元シート「${sourceSheetName}」が見つかりません。`,
        };
      }

      if (existingSheet) {
        return {
          success: false,
          message: `シート名「${newSheetName}」は既に存在します。別の名前を指定してください。`,
        };
      }

      Logger.log(
        `シート「${sourceSheetName}」を「${newSheetName}」としてコピーします。`,
      );
      copySheetWithName(ss, sourceSheet, newSheetName);
      Logger.log(`シート「${newSheetName}」を作成し、データをコピーしました。`);
      return {
        success: true,
        message: `データベースシート「${sourceSheetName}」を「${newSheetName}」としてコピーしました。`,
        newSheetName: newSheetName,
      };
    });
  } catch (err) {
    Logger.log(
      `シートコピー中にエラー (${sourceSheetName} -> ${newSheetName}): ${err}`,
    );
    let message = "シートコピー中にエラーが発生しました。";
    if (err.message && err.message.includes("Duplicate sheet name")) {
      message = `シート名「${newSheetName}」は既に存在します。`;
    } else if (err.message) {
      message += " " + err.message;
    }
    return { success: false, message: message };
  }
}

/**
 * [UI呼び出し用] 既存のデータベースシートの名前を変更する
 * 過去の検索履歴（Search_History）の「対象DB」列は当時の記録のまま残し、書き換えない。
 * @param {object} params - UIからのパラメータ
 * @param {string} params.sourceSheetName - 変更前のデータベースシート名
 * @param {string} params.newSheetName - 変更後の新しいシート名
 * @return {object} 処理結果 { success: boolean, message?: string, oldSheetName?: string, newSheetName?: string }
 */
function renameDatabaseSheet(params) {
  const safeParams = params || {};
  const sourceSheetName = safeParams.sourceSheetName
    ? String(safeParams.sourceSheetName).trim()
    : "";
  const newSheetName = safeParams.newSheetName
    ? String(safeParams.newSheetName).trim()
    : "";

  if (!sourceSheetName || !newSheetName) {
    return {
      success: false,
      message: "変更前のシート名と新しいシート名の両方が必要です。",
    };
  }
  // スプレッドシートのシート名は大文字・小文字を区別しない（getSheetByName も区別せずに探す）。
  // 完全一致だけで判定すると「pubmed_output」の指定で PubMed_Output 自体の名前が変わったり、
  // 「search_history」へ改名した DB シートが後で検索履歴シートとして扱われたりするため、大小を無視して弾く
  const isSystemNameIgnoreCase = function (name) {
    const lower = name.toLowerCase();
    return SYSTEM_SHEET_NAMES.some(function (systemName) {
      return systemName.toLowerCase() === lower;
    });
  };
  if (isSystemNameIgnoreCase(sourceSheetName)) {
    return {
      success: false,
      message: `「${sourceSheetName}」はシステム用シートのため名前を変更できません。`,
    };
  }
  if (sourceSheetName === newSheetName) {
    return {
      success: false,
      message: "変更前と同じシート名です。別の名前を指定してください。",
    };
  }
  const validationError = validateNewSheetName(newSheetName);
  if (validationError) {
    return { success: false, message: validationError };
  }
  if (isSystemNameIgnoreCase(newSheetName)) {
    return {
      success: false,
      message: `「${newSheetName}」はシステム用シート名のため使用できません。`,
    };
  }

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sourceSheet = ss.getSheetByName(sourceSheetName);

      if (!sourceSheet) {
        return {
          success: false,
          message: `変更対象のシート「${sourceSheetName}」が見つかりません。`,
        };
      }
      const oldSheetName = sourceSheet.getName();

      // 同一シートの大文字・小文字だけの変更は許可し、別シートとの重複（大小無視）を弾く。
      // GAS は getSheetByName / getSheets のたびに別の Sheet オブジェクトを返すので、
      // 同じシートかどうかは === ではなくシート ID で比べる
      const sourceSheetId = sourceSheet.getSheetId();
      const newLower = newSheetName.toLowerCase();
      const hasConflict = ss.getSheets().some(function (sheet) {
        return (
          sheet.getSheetId() !== sourceSheetId &&
          sheet.getName().toLowerCase() === newLower
        );
      });
      if (hasConflict) {
        return {
          success: false,
          message: `シート名「${newSheetName}」は既に存在します。別の名前を指定してください。`,
        };
      }

      Logger.log(
        `シート「${oldSheetName}」の名前を「${newSheetName}」へ変更します。`,
      );
      sourceSheet.setName(newSheetName);
      Logger.log(
        `シート名を「${oldSheetName}」から「${newSheetName}」へ変更しました。`,
      );
      return {
        success: true,
        message: `データベースシート名を「${oldSheetName}」から「${newSheetName}」へ変更しました。`,
        oldSheetName: oldSheetName,
        newSheetName: newSheetName,
      };
    });
  } catch (err) {
    Logger.log(
      `シート名変更中にエラー (${sourceSheetName} -> ${newSheetName}): ${err}`,
    );
    let message = "シート名の変更中にエラーが発生しました。";
    if (
      err.message &&
      (err.message.includes("Duplicate sheet name") ||
        err.message.includes("already exists"))
    ) {
      message = `シート名「${newSheetName}」は既に存在します。`;
    } else if (err.message) {
      message += " " + err.message;
    }
    return { success: false, message: message };
  }
}

/**
 * [UI呼び出し用] 指定データベースシートに保存済みの PMID 一覧（または照合結果）を返す
 * 検索画面で保存先 DB シートを切り替えたときの軽量再照合に使う。
 * @param {object} params
 * @param {string} params.databaseSheet - 照合対象のデータベースシート名
 * @param {Array<string>} [params.pmids] - 照合したい PMID 配列（指定時は一致分のみ返す）
 * @return {object} { success: boolean, data?: { savedPmids: Array<string> }, message?: string }
 */
function getDatabasePmids(params) {
  const safeParams = params || {};
  const dbSheetName = safeParams.databaseSheet
    ? String(safeParams.databaseSheet).trim()
    : "";
  if (!dbSheetName) {
    return {
      success: false,
      message: "データベースシート名が指定されていません。",
    };
  }
  if (isSystemSheetName(dbSheetName)) {
    return {
      success: false,
      message: `「${dbSheetName}」はシステム用シートのため照合できません。`,
    };
  }

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const dbSheet = ss.getSheetByName(dbSheetName);
    if (!dbSheet) {
      return {
        success: false,
        message: `指定されたデータベースシート「${dbSheetName}」が見つかりません。`,
      };
    }
    const savedSet = collectDatabasePmids(dbSheet);
    let savedPmids;
    if (Array.isArray(safeParams.pmids)) {
      const seen = new Set();
      savedPmids = [];
      safeParams.pmids.forEach(function (id) {
        const clean = String(id || "").trim();
        if (clean && savedSet.has(clean) && !seen.has(clean)) {
          seen.add(clean);
          savedPmids.push(clean);
        }
      });
    } else {
      savedPmids = Array.from(savedSet);
    }
    return { success: true, data: { savedPmids: savedPmids } };
  } catch (err) {
    Logger.log("getDatabasePmidsでエラー: " + err + "\nStack: " + err.stack);
    return {
      success: false,
      message: "保存済みPMIDの照合中にエラーが発生しました: " + err.message,
    };
  }
}
