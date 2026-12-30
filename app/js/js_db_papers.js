// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_db_papers.js
 * 責務: DB シートの論文行の書き込み（PubMed_Output から選択行の保存・論文の削除・DB 間のコピー/移動）
 * 依存: js_config.js, js_utils.js, js_db.js（拡張列・行の照合）, js_db_history.js（save イベント）,
 *   js_search_output.js（PubMed_Output の行判定）
 */

/**
 * [ヘルパー] DB シートへ追記する前に、最後のデータ行・既存の最大 No.・保存済み PMID を読む
 * 保存（saveToDatabaseSheet）とコピー・移動（copyOrMovePapersToDatabase）で共有する。
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Sheet} dbSheet - 追記先の DB シート
 * @return {{ lastDataRow: number, maxNo: number, existingPmids: Set<string>, existingCount: number }}
 *   existingCount は実データの行（B 列の Title が空でない行）の数。途中の空行は数えない
 */
function readDatabaseAppendState(dbSheet) {
  const lastDataRow = getDbLastDataRow(dbSheet);
  const existingPmids = new Set();
  let maxNo = 0;
  let existingCount = 0;
  if (lastDataRow >= 2) {
    const dbValues = dbSheet
      .getRange(2, 1, lastDataRow - 1, DB_COL.PUBMED_URL)
      .getValues();
    dbValues.forEach((row, i) => {
      // B列（Title）が空の行はデータ行ではない
      if (String(row[DB_COL.TITLE - 1]).trim() === "") return;
      existingCount++;
      const no = parseInt(row[DB_COL.NO - 1], 10);
      // A列が空・数値でない行は、読み込み時と同じく「行番号 - 1」を No. とみなす
      maxNo = Math.max(maxNo, isNaN(no) ? i + 1 : no);
      const pmid = extractPmidFromUrl(row[DB_COL.PUBMED_URL - 1]);
      if (pmid) existingPmids.add(pmid);
    });
  }
  return {
    lastDataRow: lastDataRow,
    maxNo: maxNo,
    existingPmids: existingPmids,
    existingCount: existingCount,
  };
}

/**
 * [ヘルパー] DB シートへ追記する前に、1 枚あたりの上限（DB_MAX_PAPERS）を超えないかを確かめる
 * 保存（saveToDatabaseSheet）とコピー・移動（copyOrMovePapersToDatabase）で共有する。
 * - 既に上限を超えている（手作業の編集などで 1,001 件以上）シートは、追加件数に関係なく止める
 *   （重複だけで書き込みが 0 件の操作も止める。読み込みを止める loadDatabaseSheet と同じ厳格な扱い）
 * - 新規追加で上限を超える場合も止める。新規追加が 0 件で上限以内なら、重複スキップとして通す
 * @param {string} sheetName - 追記先の DB シート名
 * @param {number} existingCount - 追記先の実データ行数（readDatabaseAppendState の existingCount）
 * @param {number} addCount - 重複を除いた新規追加の件数
 * @param {string} actionLabel - 文言に入れる操作名（"保存" / "コピー" / "移動"）
 * @return {{ ok: boolean, message?: string }}
 */
function checkDatabasePaperLimit(sheetName, existingCount, addCount, actionLabel) {
  const limitText = DB_MAX_PAPERS.toLocaleString();
  if (existingCount > DB_MAX_PAPERS) {
    return {
      ok: false,
      message: `データベースシート「${sheetName}」には既に上限（${limitText}件）を超える ${existingCount.toLocaleString()}件が保存されているため${actionLabel}できません。スプレッドシート上で ${limitText}件以下に減らすか、新しいデータベースシートを作成してください。`,
    };
  }
  if (addCount > 0 && existingCount + addCount > DB_MAX_PAPERS) {
    const remaining = Math.max(0, DB_MAX_PAPERS - existingCount);
    return {
      ok: false,
      message: `データベースシート「${sheetName}」の保存上限（${limitText}件）を超えるため${actionLabel}を中止しました。現在 ${existingCount.toLocaleString()}件、新規追加予定 ${addCount.toLocaleString()}件（残り枠 ${remaining.toLocaleString()}件）。選択を減らすか、新しいデータベースシートを作成してください。`,
    };
  }
  return { ok: true };
}

/**
 * [ヘルパー] コピー元の行（PubMed_Output または DB シート。B〜I 列は同じ並び）から DB シートの A〜J 列の 1 行を組み立てる
 * - DB シートのデータ行定義（B 列非空）を守るため、Title が空ならプレースホルダーで補う
 * - URL 列 G〜I と数値列 A を除く全テキスト列に数式化防御を適用する
 * @param {number} no - A 列に書く No.
 * @param {Array} srcRow - コピー元の行
 * @param {any} searchWord - J 列に書く検索語
 * @return {Array} A〜J 列の値
 */
function buildDatabaseRowFromSource(no, srcRow, searchWord) {
  const titleCell =
    String(srcRow[DB_COL.TITLE - 1] || "").trim() !== ""
      ? srcRow[DB_COL.TITLE - 1]
      : PLACEHOLDER_VALUES.TITLE;
  return [
    no,
    sanitizeSheetTextCell(titleCell),
    sanitizeSheetTextCell(srcRow[DB_COL.ABSTRACT - 1]),
    sanitizeSheetTextCell(srcRow[DB_COL.YEAR - 1]),
    sanitizeSheetTextCell(srcRow[DB_COL.JOURNAL - 1]),
    sanitizeSheetTextCell(srcRow[DB_COL.AUTHORS - 1]),
    srcRow[DB_COL.PUBMED_URL - 1],
    srcRow[DB_COL.PMC_URL - 1],
    srcRow[DB_COL.DOI_URL - 1],
    sanitizeSheetTextCell(searchWord),
  ];
}

/**
 * [ヘルパー] DB シートの最後のデータ行の次へ A〜J 列と拡張列を追記する
 * - 行が足りなければシートに行を追加する（論文の件数の上限 DB_MAX_PAPERS は、
 *   呼び出し元が checkDatabasePaperLimit で事前に確かめる）
 * - 拡張列の値がある、または追記先に既に拡張列がある場合は拡張列をすべて確保して書き込む（黙って捨てない）
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Sheet} dbSheet - 追記先の DB シート
 * @param {number} lastDataRow - 追記前の最後のデータ行（readDatabaseAppendState の値）
 * @param {Array<Array>} newRows - A〜J 列の行
 * @param {Array<object>} newRowsExtra - newRows と同じ順の拡張列の値
 * @param {string} tz - スプレッドシートのタイムゾーン
 */
function appendRowsToDatabaseSheet(dbSheet, lastDataRow, newRows, newRowsExtra, tz) {
  if (newRows.length === 0) return;
  const startRow = lastDataRow + 1;
  const neededLastRow = startRow + newRows.length - 1;
  const maxRows = dbSheet.getMaxRows();
  if (neededLastRow > maxRows) {
    dbSheet.insertRowsAfter(maxRows, neededLastRow - maxRows);
  }
  dbSheet
    .getRange(startRow, 1, newRows.length, DB_COLUMN_COUNT)
    .setValues(newRows);

  const existingDbExtraMap = resolveExtraColumnMap(dbSheet, DB_COLUMN_COUNT);
  if (
    hasAnyExtraColumnValues(newRowsExtra) ||
    Object.keys(existingDbExtraMap).length > 0
  ) {
    const dbExtraMap = ensureExtraColumns(
      dbSheet,
      EXTRA_COLUMN_IDS,
      DB_COLUMN_COUNT,
    );
    writeExtraColumnsForRows(dbSheet, startRow, newRowsExtra, dbExtraMap, tz);
  }
}

/**
 * [ヘルパー] saveToDatabaseSheet の入力を検証し、保存に使う値へ整える
 * 有効な正の整数だけを取り出し、同一リクエスト内の重複番号（PMID欠損論文の二重保存）も防ぐ。
 * @param {object} safeParams - saveToDatabaseSheet の params（呼び出し元で null / undefined を {} に補完した値）
 * @return {{ ok: boolean, response?: object, dbSheetName?: string, paperNumbers?: Array<number>,
 *   searchWord?: string, expectedPmids?: Array<string>|null }}
 */
function validateSaveToDatabaseParams(safeParams) {
  const dbSheetName = safeParams.databaseSheet
    ? String(safeParams.databaseSheet).trim()
    : "";
  const fail = (message) => ({ ok: false, response: { success: false, message: message } });

  if (!dbSheetName) {
    return fail("保存先のデータベースシート名が指定されていません。");
  }
  if (isSystemSheetName(dbSheetName)) {
    return fail(`「${dbSheetName}」はシステム用シートのため保存できません。`);
  }
  if (
    !safeParams.selectedPapers ||
    !Array.isArray(safeParams.selectedPapers) ||
    safeParams.selectedPapers.length === 0
  ) {
    return fail("保存対象の論文番号が指定されていません。");
  }

  const seenNumbers = new Set();
  const paperNumbers = [];
  safeParams.selectedPapers.forEach((no) => {
    const parsed = parseInt(String(no).trim(), 10);
    if (!isNaN(parsed) && parsed > 0 && !seenNumbers.has(parsed)) {
      seenNumbers.add(parsed);
      paperNumbers.push(parsed);
    }
  });
  if (paperNumbers.length === 0) {
    return fail("有効な論文番号が指定されていません。");
  }

  return {
    ok: true,
    dbSheetName: dbSheetName,
    paperNumbers: paperNumbers,
    searchWord: safeParams.keyword ? String(safeParams.keyword) : "",
    expectedPmids: Array.isArray(safeParams.expectedPmids)
      ? safeParams.expectedPmids
      : null,
  };
}

/**
 * [ヘルパー] 保存のコピー元（PubMed_Output の A〜I 列＋存在すれば拡張列）をデータがある範囲だけ一括で読む
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Sheet} pubmedSheet - PubMed_Output シート
 * @return {{ sourceRows: Array<Array>, srcExtraMap: object }}
 */
function readSaveToDatabaseSourceRows(pubmedSheet) {
  const srcExtraMap = resolveExtraColumnMap(pubmedSheet, OUTPUT_COLUMN_COUNT);
  const srcReadCols = Math.max(
    OUTPUT_COLUMN_COUNT,
    getMaxExtraColumnIndex(srcExtraMap),
  );
  const availableRows = Math.min(
    PUBMED_MAX_RESULTS,
    Math.max(0, pubmedSheet.getLastRow() - 1),
  );
  const sourceRows =
    availableRows > 0
      ? pubmedSheet.getRange(2, 1, availableRows, srcReadCols).getValues()
      : [];
  return { sourceRows: sourceRows, srcExtraMap: srcExtraMap };
}

/**
 * [ヘルパー] 画面の検索結果の PMID と PubMed_Output の内容が一致しているかを確かめる
 * （別タブで再検索した場合の取り違え防止）
 * @param {Array<string|number>} selectedPapers - 画面から渡された論文番号（整える前の値）
 * @param {Array<string>} expectedPmids - selectedPapers と同じ順の PMID
 * @param {Array<Array>} sourceRows - PubMed_Output の 2 行目以降の値
 * @return {boolean} 食い違いがあれば true
 */
function hasSaveToDatabasePmidMismatch(selectedPapers, expectedPmids, sourceRows) {
  for (let k = 0; k < selectedPapers.length; k++) {
    const no = parseInt(String(selectedPapers[k]).trim(), 10);
    const expected = String(expectedPmids[k] || "").trim();
    if (isNaN(no) || no < 1 || no > PUBMED_MAX_RESULTS || !expected) {
      continue;
    }
    const srcRow = no <= sourceRows.length ? sourceRows[no - 1] : null;
    const actual = srcRow ? extractPmidFromUrl(srcRow[DB_COL.PUBMED_URL - 1]) : "";
    if (actual !== expected) {
      Logger.log(
        `PMID不一致: No.${no} 画面=${expected} シート=${actual || "(なし)"}`,
      );
      return true;
    }
  }
  return false;
}

/**
 * [ヘルパー] 保存する論文番号ごとに、DB シートへ追記する行を組み立てる
 * - PubMed_Output に無い番号は missingCount、DB（または同じリクエスト内）に同じ PMID があれば duplicateCount に数える
 * - savedPmids は保存した PMID と保存済みだった PMID を、重複なく指定順に並べたもの
 * @param {Array<number>} paperNumbers - 整えた論文番号
 * @param {{ sourceRows: Array<Array>, srcExtraMap: object }} source - readSaveToDatabaseSourceRows の値
 * @param {{ maxNo: number, existingPmids: Set<string> }} appendState - readDatabaseAppendState の値（existingPmids は追記分も足される）
 * @param {string} searchWord - J 列に書く検索キーワード
 * @param {string} tz - スプレッドシートのタイムゾーン
 * @return {{ newRows: Array<Array>, newRowsExtra: Array<object>, savedPmids: Array<string>,
 *   duplicateCount: number, missingCount: number }}
 */
function buildSaveToDatabaseRows(paperNumbers, source, appendState, searchWord, tz) {
  const sourceRows = source.sourceRows;
  const existingPmids = appendState.existingPmids;
  let maxNo = appendState.maxNo;
  const newRows = [];
  const newRowsExtra = [];
  const savedPmids = [];
  const savedSet = new Set();
  const markSaved = (pmid) => {
    if (!savedSet.has(pmid)) {
      savedSet.add(pmid);
      savedPmids.push(pmid);
    }
  };
  let duplicateCount = 0;
  let missingCount = 0;

  paperNumbers.forEach((noVal) => {
    const src = noVal <= sourceRows.length ? sourceRows[noVal - 1] : null;
    if (!src || isPubMedOutputRowEmpty(src)) {
      Logger.log("論文No." + noVal + " は PubMed_Output にありません。");
      missingCount++;
      return;
    }
    const pmid = extractPmidFromUrl(src[DB_COL.PUBMED_URL - 1]);
    if (pmid && existingPmids.has(pmid)) {
      duplicateCount++;
      markSaved(pmid);
      return;
    }
    if (pmid) {
      existingPmids.add(pmid); // 同じ保存リクエスト内の重複も防ぐ
      markSaved(pmid);
    }
    maxNo++;
    newRows.push(buildDatabaseRowFromSource(maxNo, src, searchWord));
    newRowsExtra.push(extractExtraValuesFromRow(src, source.srcExtraMap, tz));
  });

  return {
    newRows: newRows,
    newRowsExtra: newRowsExtra,
    savedPmids: savedPmids,
    duplicateCount: duplicateCount,
    missingCount: missingCount,
  };
}

/**
 * [ヘルパー] 検索履歴（Search_History）へ保存イベントを追記する（失敗しても保存本体は成功扱い）
 * 画面から明示的に searchId が渡された場合のみ記録し、空のときに LAST_SEARCH_META から
 * 推測補完して別検索へ誤紐付けする事故を防ぐ。
 * 呼び出し元は withDocumentLock() 内で実行すること。
 * @param {Spreadsheet} ss
 * @param {any} searchId - 画面から渡された searchId
 * @param {string} dbSheetName - 保存先の DB シート名
 * @param {number} savedCount
 * @param {number} duplicateCount
 */
function appendSaveToDatabaseHistoryEvent(ss, searchId, dbSheetName, savedCount, duplicateCount) {
  try {
    const targetSearchId = searchId ? String(searchId).trim() : "";
    if (targetSearchId) {
      appendSearchHistoryEventUnlocked(ss, {
        searchId: targetSearchId,
        eventType: "save",
        databaseSheet: dbSheetName,
        savedCount: savedCount,
        duplicateCount: duplicateCount,
      });
    }
  } catch (histErr) {
    Logger.log("保存イベントの履歴追記に失敗（処理は続行）: " + histErr);
  }
}

/**
 * [UI呼び出し用] 選別された論文をデータベースシートに保存（追記）する
 * @param {object} params - UIからのパラメータ
 * @param {string} params.databaseSheet - 保存先のデータベースシート名
 * @param {Array<string|number>} params.selectedPapers - 保存する論文番号の配列
 * @param {Array<string>} [params.expectedPmids] - selectedPapers と同じ順の PMID（画面の検索結果から）。
 *   指定時は PubMed_Output の内容と照合し、食い違えば保存しない（別タブで再検索した場合の取り違え防止）
 * @param {string} params.keyword - 保存時に記録する検索キーワード
 * @return {object} 処理結果
 *   { success: boolean, data?: { savedCount, duplicateCount, missingCount }, message?: string }
 *
 * - 最後のデータ行の次から追記し、A列の No. は「既存の最大 No. + 1」から振る
 * - PMID（G列の URL から取り出す）が既に DB にある論文は保存しない
 * - 行が足りなければシートに行を追加する
 * - 新規追加で 1 枚あたりの上限（DB_MAX_PAPERS）を超える場合は事前に止め、1 行も書かず履歴も追記しない
 */
function saveToDatabaseSheet(params) {
  const safeParams = params || {};
  const input = validateSaveToDatabaseParams(safeParams);
  if (!input.ok) return input.response;
  const dbSheetName = input.dbSheetName;
  const paperNumbers = input.paperNumbers;

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const tz = getSpreadsheetTimeZoneSafe(ss);
      const pubmedSheet = ss.getSheetByName(SHEET_NAMES.OUTPUT);
      const dbSheet = ss.getSheetByName(dbSheetName);

      if (!pubmedSheet) {
        return {
          success: false,
          message:
            "コピー元の PubMed_Output シートが見つかりません。もう一度検索してから保存してください（シートは検索結果の取得時に自動で作成されます）。",
        };
      }
      if (!dbSheet) {
        return {
          success: false,
          message:
            "保存先のデータベースシート「" +
            dbSheetName +
            "」が見つかりません。",
        };
      }

      const source = readSaveToDatabaseSourceRows(pubmedSheet);

      // 画面の検索結果と PubMed_Output が一致しているかを先に確かめる
      if (
        input.expectedPmids &&
        hasSaveToDatabasePmidMismatch(
          safeParams.selectedPapers,
          input.expectedPmids,
          source.sourceRows,
        )
      ) {
        return {
          success: false,
          message:
            "PubMed_Output シートの内容が画面の検索結果と一致しません（別のタブで検索した可能性があります）。もう一度検索してから保存してください。",
        };
      }

      const appendState = readDatabaseAppendState(dbSheet);
      const built = buildSaveToDatabaseRows(
        paperNumbers,
        source,
        appendState,
        input.searchWord,
        tz,
      );
      // 上限を超えるなら 1 行も書かず、Search_History の save イベントも追記しない
      const limitCheck = checkDatabasePaperLimit(
        dbSheetName,
        appendState.existingCount,
        built.newRows.length,
        "保存",
      );
      if (!limitCheck.ok) {
        Logger.log("データベースへの保存を上限超過で中止: " + dbSheetName);
        return { success: false, message: limitCheck.message };
      }
      appendRowsToDatabaseSheet(
        dbSheet,
        appendState.lastDataRow,
        built.newRows,
        built.newRowsExtra,
        tz,
      );

      const savedCount = built.newRows.length;
      const duplicateCount = built.duplicateCount;
      const missingCount = built.missingCount;
      Logger.log(
        `データベースへの保存完了: 保存=${savedCount}, 重複=${duplicateCount}, 該当なし=${missingCount} (リクエスト ${paperNumbers.length}件)`,
      );

      if (savedCount === 0 && duplicateCount === 0) {
        return {
          success: false,
          message:
            "指定された番号の論文データをPubMed_Outputシートから取得できませんでした。",
        };
      }

      appendSaveToDatabaseHistoryEvent(
        ss,
        safeParams.searchId,
        dbSheetName,
        savedCount,
        duplicateCount,
      );

      const notes = [];
      if (duplicateCount > 0)
        notes.push(duplicateCount + "件は保存済みのためスキップしました");
      if (missingCount > 0)
        notes.push(missingCount + "件は検索結果に見つかりませんでした");
      return {
        success: true,
        data: {
          savedCount: savedCount,
          duplicateCount: duplicateCount,
          missingCount: missingCount,
          savedPmids: built.savedPmids,
        },
        message: notes.length > 0 ? notes.join("。") + "。" : "",
      };
    });
  } catch (err) {
    Logger.log("saveToDatabaseSheetでエラー: " + err + "\nStack: " + err.stack);
    return {
      success: false,
      message:
        "データベース保存中にサーバー側で予期せぬエラーが発生しました: " +
        err.message,
    };
  }
}

/**
 * [UI呼び出し用] データベースシートから指定された論文を一括削除する
 * 連続する行をグルーピングして後ろから deleteRows(startRow, count) で削除する。
 * @param {object} params
 * @param {string} params.databaseSheet - 対象データベースシート名
 * @param {Array<{pmid?: string, no?: string|number, title?: string}>} params.targets - 削除対象
 * @return {object} { success: boolean, data?: { deletedCount, notFoundCount }, message?: string }
 */
function deletePapersFromDatabase(params) {
  const safeParams = params || {};
  const dbSheetName = safeParams.databaseSheet
    ? String(safeParams.databaseSheet).trim()
    : "";
  const targets = Array.isArray(safeParams.targets) ? safeParams.targets : [];

  if (!dbSheetName) {
    return {
      success: false,
      message: "データベースシート名が指定されていません。",
    };
  }
  if (isSystemSheetName(dbSheetName)) {
    return {
      success: false,
      message: `「${dbSheetName}」はシステム用シートのため編集できません。`,
    };
  }
  if (targets.length === 0) {
    return {
      success: false,
      message: "削除対象の論文が選択されていません。",
    };
  }

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const dbSheet = ss.getSheetByName(dbSheetName);
      if (!dbSheet) {
        return {
          success: false,
          message: `指定されたデータベースシート「${dbSheetName}」が見つかりません。`,
        };
      }

      const lastDataRow = getDbLastDataRow(dbSheet);
      if (lastDataRow < 2) {
        return {
          success: false,
          message: "シートに削除対象の論文データがありません。",
        };
      }

      const dbValues = dbSheet
        .getRange(2, 1, lastDataRow - 1, DB_COLUMN_COUNT)
        .getValues();
      const matchResult = findMatchingDbRowIndices(dbValues, targets);
      const rowNumbers = matchResult.matchedIndices.map(function (idx) {
        return idx + 2;
      });
      const groups = groupConsecutiveRowsDesc(rowNumbers);

      if (groups.length === 0) {
        return {
          success: false,
          message:
            "指定された論文がシート上に見つかりませんでした。シートを更新してから再度お試しください。",
        };
      }

      groups.forEach(function (g) {
        dbSheet.deleteRows(g.startRow, g.count);
      });

      const deletedCount = rowNumbers.length;
      Logger.log(
        `deletePapersFromDatabase 完了: sheet=${dbSheetName}, 削除=${deletedCount}件, 未一致=${matchResult.notFoundCount}件`,
      );
      let message = `${deletedCount}件の論文を「${dbSheetName}」から削除しました。`;
      if (matchResult.notFoundCount > 0) {
        message += `（${matchResult.notFoundCount}件はシート上に見つかりませんでした）`;
      }
      return {
        success: true,
        data: {
          deletedCount: deletedCount,
          notFoundCount: matchResult.notFoundCount,
        },
        message: message,
      };
    });
  } catch (err) {
    Logger.log(
      "deletePapersFromDatabaseでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message: "論文の削除中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [ヘルパー] copyOrMovePapersToDatabase の入力を検証し、処理に使う値へ整える
 * @param {object} safeParams - copyOrMovePapersToDatabase の params（呼び出し元で null / undefined を {} に補完した値）
 * @return {{ ok: boolean, response?: object, sourceSheetName?: string, targetSheetName?: string,
 *   targets?: Array<object>, isMove?: boolean, deleteDuplicateFromSource?: boolean }}
 */
function validateCopyOrMoveParams(safeParams) {
  const sourceSheetName = safeParams.sourceSheet
    ? String(safeParams.sourceSheet).trim()
    : "";
  const targetSheetName = safeParams.targetSheet
    ? String(safeParams.targetSheet).trim()
    : "";
  const targets = Array.isArray(safeParams.targets) ? safeParams.targets : [];
  const fail = (message) => ({ ok: false, response: { success: false, message: message } });

  if (!sourceSheetName || !targetSheetName) {
    return fail("コピー元とコピー先のデータベースシートを指定してください。");
  }
  if (sourceSheetName === targetSheetName) {
    return fail("コピー元と異なるデータベースシートを指定してください。");
  }
  if (isSystemSheetName(sourceSheetName) || isSystemSheetName(targetSheetName)) {
    return fail("システム用シートはコピー・移動の対象にできません。");
  }
  if (targets.length === 0) {
    return fail("対象の論文が選択されていません。");
  }
  return {
    ok: true,
    sourceSheetName: sourceSheetName,
    targetSheetName: targetSheetName,
    targets: targets,
    isMove: Boolean(safeParams.move),
    deleteDuplicateFromSource: Boolean(safeParams.deleteDuplicateFromSource),
  };
}

/**
 * [ヘルパー] 元シートで一致した行から、転記先へ追記する行と元シートから消す行を組み立てる
 * - 元シートの並び順を維持して転記する
 * - 転記先（または同じリクエスト内）に同じ PMID があればスキップし、移動かつ deleteDuplicateFromSource のときだけ元から消す
 * @param {Array<Array>} srcValues - 元シートの 2 行目以降の値
 * @param {Array<number>} matchedIndices - findMatchingDbRowIndices が返した srcValues の添字
 * @param {object} srcExtraMap - 元シートの拡張列の位置
 * @param {{ maxNo: number, existingPmids: Set<string> }} appendState - 転記先の readDatabaseAppendState の値（existingPmids は転記分も足される）
 * @param {{ isMove: boolean, deleteDuplicateFromSource: boolean }} options
 * @param {string} tz - スプレッドシートのタイムゾーン
 * @return {{ newRows: Array<Array>, newRowsExtra: Array<object>, rowsToDeleteFromSource: Array<number>, duplicateCount: number }}
 */
function buildCopyOrMoveRows(srcValues, matchedIndices, srcExtraMap, appendState, options, tz) {
  const existingPmids = appendState.existingPmids;
  let maxNo = appendState.maxNo;
  const newRows = [];
  const newRowsExtra = [];
  const rowsToDeleteFromSource = [];
  let duplicateCount = 0;

  const sortedMatched = matchedIndices.slice().sort(function (a, b) {
    return a - b;
  });
  sortedMatched.forEach(function (idx) {
    const srcRow = srcValues[idx];
    const pmid = extractPmidFromUrl(srcRow[DB_COL.PUBMED_URL - 1]);
    if (pmid && existingPmids.has(pmid)) {
      duplicateCount++;
      if (options.isMove && options.deleteDuplicateFromSource) {
        rowsToDeleteFromSource.push(idx + 2);
      }
      return;
    }
    if (pmid) existingPmids.add(pmid);
    maxNo++;
    newRows.push(
      buildDatabaseRowFromSource(maxNo, srcRow, srcRow[DB_COL.SEARCH_WORD - 1]),
    );
    newRowsExtra.push(extractExtraValuesFromRow(srcRow, srcExtraMap, tz));
    if (options.isMove) {
      rowsToDeleteFromSource.push(idx + 2);
    }
  });

  return {
    newRows: newRows,
    newRowsExtra: newRowsExtra,
    rowsToDeleteFromSource: rowsToDeleteFromSource,
    duplicateCount: duplicateCount,
  };
}

/**
 * [ヘルパー] copyOrMovePapersToDatabase の結果を画面に出す日本語文にする
 * @param {{ isMove: boolean, deleteDuplicateFromSource: boolean, targetSheetName: string }} input
 * @param {number} transferredCount
 * @param {number} duplicateCount
 * @param {number} notFoundCount
 * @return {string}
 */
function buildCopyOrMoveMessage(input, transferredCount, duplicateCount, notFoundCount) {
  const actionLabel = input.isMove ? "移動" : "コピー";
  const notes = [];
  if (transferredCount > 0) {
    notes.push(
      `${transferredCount}件の論文を「${input.targetSheetName}」へ${actionLabel}しました`,
    );
  } else {
    notes.push(`新規に${actionLabel}された論文はありませんでした`);
  }
  if (duplicateCount > 0) {
    if (input.isMove && input.deleteDuplicateFromSource) {
      notes.push(
        `重複${duplicateCount}件は転記をスキップし、元シートから削除しました`,
      );
    } else if (input.isMove) {
      notes.push(
        `重複${duplicateCount}件はスキップし、安全のため元シートに残しました`,
      );
    } else {
      notes.push(`重複${duplicateCount}件はスキップしました`);
    }
  }
  if (notFoundCount > 0) {
    notes.push(`${notFoundCount}件は元シート上に見つかりませんでした`);
  }
  return notes.join("。") + "。";
}

/**
 * [UI呼び出し用] 選択された論文を別のデータベースシートへコピーまたは移動する
 * - A〜J 列に加え、元シートにある拡張列（PM_PubTypes / PM_RetractionStatus / PM_RetractionCheckedAt / PM_AbstractJa）も転記する
 * - 移動先に同一 PMID が既にある場合はスキップし、移動時は既定で元シートに残す（deleteDuplicateFromSource=true のみ元からも削除）
 * - 転記先が 1 枚あたりの上限（DB_MAX_PAPERS）を超える場合は事前に止め、転記も元シートの削除もしない
 *
 * @param {object} params
 * @param {string} params.sourceSheet - 元データベースシート名
 * @param {string} params.targetSheet - 先データベースシート名
 * @param {Array<{pmid?: string, no?: string|number, title?: string}>} params.targets - 対象論文
 * @param {boolean} [params.move=false] - true なら移動（転記後に元シートから削除）
 * @param {boolean} [params.deleteDuplicateFromSource=false] - 移動時、移動先と重複する論文も元シートから削除するか
 * @return {object}
 */
function copyOrMovePapersToDatabase(params) {
  const input = validateCopyOrMoveParams(params || {});
  if (!input.ok) return input.response;
  const sourceSheetName = input.sourceSheetName;
  const targetSheetName = input.targetSheetName;
  const isMove = input.isMove;

  try {
    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const tz = getSpreadsheetTimeZoneSafe(ss);
      const sourceSheet = ss.getSheetByName(sourceSheetName);
      const targetSheet = ss.getSheetByName(targetSheetName);

      if (!sourceSheet) {
        return {
          success: false,
          message: `元シート「${sourceSheetName}」が見つかりません。`,
        };
      }
      if (!targetSheet) {
        return {
          success: false,
          message: `先シート「${targetSheetName}」が見つかりません。`,
        };
      }

      const srcLastDataRow = getDbLastDataRow(sourceSheet);
      if (srcLastDataRow < 2) {
        return {
          success: false,
          message: `元シート「${sourceSheetName}」に論文データがありません。`,
        };
      }

      const srcExtraMap = resolveExtraColumnMap(sourceSheet, DB_COLUMN_COUNT);
      const srcReadCols = Math.max(
        DB_COLUMN_COUNT,
        getMaxExtraColumnIndex(srcExtraMap),
      );
      const srcValues = sourceSheet
        .getRange(2, 1, srcLastDataRow - 1, srcReadCols)
        .getValues();

      const matchResult = findMatchingDbRowIndices(srcValues, input.targets);
      if (matchResult.matchedIndices.length === 0) {
        return {
          success: false,
          message:
            "指定された論文が元シート上に見つかりませんでした。シートを更新してから再度お試しください。",
        };
      }

      const appendState = readDatabaseAppendState(targetSheet);
      const built = buildCopyOrMoveRows(
        srcValues,
        matchResult.matchedIndices,
        srcExtraMap,
        appendState,
        input,
        tz,
      );
      // 上限を超えるなら 1 行も書かず、移動でも元シートの行（重複の削除予定分を含む）を消さない
      const limitCheck = checkDatabasePaperLimit(
        targetSheetName,
        appendState.existingCount,
        built.newRows.length,
        isMove ? "移動" : "コピー",
      );
      if (!limitCheck.ok) {
        Logger.log(
          `copyOrMovePapersToDatabase を上限超過で中止: ${sourceSheetName} -> ${targetSheetName}`,
        );
        return { success: false, message: limitCheck.message };
      }
      appendRowsToDatabaseSheet(
        targetSheet,
        appendState.lastDataRow,
        built.newRows,
        built.newRowsExtra,
        tz,
      );

      if (isMove && built.rowsToDeleteFromSource.length > 0) {
        groupConsecutiveRowsDesc(built.rowsToDeleteFromSource).forEach(
          function (g) {
            sourceSheet.deleteRows(g.startRow, g.count);
          },
        );
      }

      const transferredCount = built.newRows.length;
      const duplicateCount = built.duplicateCount;
      const deletedFromSourceCount = isMove
        ? built.rowsToDeleteFromSource.length
        : 0;
      Logger.log(
        `copyOrMovePapersToDatabase 完了 (${isMove ? "移動" : "コピー"}): ${sourceSheetName} -> ${targetSheetName}, 転記=${transferredCount}, 重複=${duplicateCount}, 元削除=${deletedFromSourceCount}`,
      );
      return {
        success: true,
        data: {
          transferredCount: transferredCount,
          duplicateCount: duplicateCount,
          deletedFromSourceCount: deletedFromSourceCount,
          notFoundCount: matchResult.notFoundCount,
        },
        message: buildCopyOrMoveMessage(
          input,
          transferredCount,
          duplicateCount,
          matchResult.notFoundCount,
        ),
      };
    });
  } catch (err) {
    Logger.log(
      "copyOrMovePapersToDatabaseでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message: "論文のコピー・移動中にエラーが発生しました: " + err.message,
    };
  }
}
