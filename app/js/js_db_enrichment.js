// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_db_enrichment.js
 * 責務: DB シートの論文情報を NCBI から補う処理（撤回情報の最新化・引用出力用の書誌のチャンク取得）
 * 依存: js_config.js, js_utils.js（論文 URL・PMID 抽出）, js_api_ncbi.js, js_settings.js（NCBI API キー・失敗時の文）,
 *   js_db.js（最終データ行・拡張列）
 */

/**
 * [UI呼び出し用] データベースシートの撤回ステータスをチャンク単位で再照会・更新する
 * - 行番号ではなくチャンクごとに G 列の PMID で対象行を照合し、途中での行削除・並べ替えによる行ズレを防ぐ
 * - eFetch XML に含まれなかった PMID は「問題なし」へ上書きせず、既存の撤回状態・確認日を維持する
 * - PM_PubTypes が空の行があれば同時に補完する
 *
 * @param {object} params
 * @param {string} params.databaseSheet - 対象データベースシート名
 * @param {Array<string>} params.pmids - 今回のバッチで照会する PMID 配列（最大 100 件推奨）
 * @return {object}
 */
function refreshRetractionStatusChunk(params) {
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
      message: `「${dbSheetName}」はシステム用シートのため更新できません。`,
    };
  }

  const rawPmids = Array.isArray(safeParams.pmids) ? safeParams.pmids : [];
  const uniquePmids = [];
  const seenPmid = new Set();
  rawPmids.forEach(function (id) {
    const clean = String(id || "").trim();
    if (/^\d+$/.test(clean) && !seenPmid.has(clean)) {
      seenPmid.add(clean);
      uniquePmids.push(clean);
    }
  });

  if (uniquePmids.length === 0) {
    return {
      success: true,
      data: {
        updatedRows: 0,
        matchedPmids: 0,
        notFoundCount: 0,
        retractedCount: 0,
        concernCount: 0,
        noticeCount: 0,
        checkedAt: "",
      },
    };
  }

  try {
    const ncbiApiKey = getNcbiApiKey_();

    Logger.log(
      `refreshRetractionStatusChunk 開始: sheet=${dbSheetName}, pmids=${uniquePmids.length}件`,
    );
    const fetchedPapers = getPaperInfoFromPubMed(
      uniquePmids.join(","),
      ncbiApiKey,
    );
    if (fetchedPapers === null) {
      return {
        success: false,
        message: buildNcbiFailureMessage(
          "PubMed からの撤回情報取得に失敗しました。時間をおいて再度お試しください。",
          ncbiApiKey,
        ),
      };
    }

    const paperByPmid = {};
    fetchedPapers.forEach(function (p) {
      const pmid = p && p.PMID ? String(p.PMID).trim() : "";
      if (pmid) paperByPmid[pmid] = p;
    });

    const notFoundCount = uniquePmids.filter(function (id) {
      return !Object.prototype.hasOwnProperty.call(paperByPmid, id);
    }).length;

    return withDocumentLock(function () {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const tz = getSpreadsheetTimeZoneSafe(ss);
      const checkedAt = normalizeSheetDateString(new Date(), tz, "yyyy-MM-dd");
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
          success: true,
          data: {
            updatedRows: 0,
            matchedPmids: Object.keys(paperByPmid).length,
            notFoundCount: notFoundCount,
            retractedCount: 0,
            concernCount: 0,
            noticeCount: 0,
            checkedAt: checkedAt,
          },
        };
      }

      const extraColMap = ensureExtraColumns(
        dbSheet,
        EXTRA_COLUMN_IDS,
        DB_COLUMN_COUNT,
      );
      const readCols = Math.max(
        DB_COLUMN_COUNT,
        getMaxExtraColumnIndex(extraColMap),
      );
      const rowCount = lastDataRow - 1;
      const values = dbSheet.getRange(2, 1, rowCount, readCols).getValues();

      const updatedRowEntries = [];
      let updatedRows = 0;
      let retractedCount = 0;
      let concernCount = 0;
      let noticeCount = 0;

      for (let i = 0; i < values.length; i++) {
        const row = values[i];
        const title = String(row[DB_COL.TITLE - 1] || "").trim();
        if (!title) continue;
        const pmid = extractPmidFromUrl(row[DB_COL.PUBMED_URL - 1]);
        const fetched =
          pmid && Object.prototype.hasOwnProperty.call(paperByPmid, pmid)
            ? paperByPmid[pmid]
            : null;
        if (!fetched) continue;

        const currentExtra = extractExtraValuesFromRow(row, extraColMap, tz);
        const nextStatus = fetched.PM_RetractionStatus || "";
        const nextPubTypes =
          String(currentExtra.PM_PubTypes || "").trim() !== ""
            ? currentExtra.PM_PubTypes
            : fetched.PM_PubTypes || "";

        updatedRowEntries.push({
          rowNum: i + 2,
          extra: {
            PM_PubTypes: nextPubTypes,
            PM_RetractionStatus: nextStatus,
            PM_RetractionCheckedAt: checkedAt,
          },
        });
        updatedRows++;
        if (nextStatus === "retracted") retractedCount++;
        else if (nextStatus === "concern") concernCount++;
        else if (nextStatus === "retraction_notice") noticeCount++;
      }

      if (updatedRowEntries.length > 0) {
        // 更新があった連続行区間だけを書き込む（対象外行のセルや手編集済み日付セルを触らない）
        const segments = [];
        let segStart = updatedRowEntries[0].rowNum;
        let segExtras = [updatedRowEntries[0].extra];
        let prevRowNum = updatedRowEntries[0].rowNum;
        for (let k = 1; k < updatedRowEntries.length; k++) {
          const entry = updatedRowEntries[k];
          if (entry.rowNum === prevRowNum + 1) {
            segExtras.push(entry.extra);
          } else {
            segments.push({ startRow: segStart, extras: segExtras });
            segStart = entry.rowNum;
            segExtras = [entry.extra];
          }
          prevRowNum = entry.rowNum;
        }
        segments.push({ startRow: segStart, extras: segExtras });

        segments.forEach(function (seg) {
          writeExtraColumnsForRows(
            dbSheet,
            seg.startRow,
            seg.extras,
            extraColMap,
            tz,
          );
        });
      }

      Logger.log(
        `refreshRetractionStatusChunk 完了: 更新=${updatedRows}行, 未返却=${notFoundCount}件, 撤回=${retractedCount}, 懸念=${concernCount}, 通知=${noticeCount}`,
      );
      return {
        success: true,
        data: {
          updatedRows: updatedRows,
          matchedPmids: Object.keys(paperByPmid).length,
          notFoundCount: notFoundCount,
          retractedCount: retractedCount,
          concernCount: concernCount,
          noticeCount: noticeCount,
          checkedAt: checkedAt,
        },
      };
    });
  } catch (err) {
    Logger.log(
      "refreshRetractionStatusChunkでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message: "撤回情報の再照会中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [UI呼び出し用] 引用エクスポート（RIS / BibTeX / Vancouver）用の構造化書誌を eFetch で再取得する
 * @param {object} params
 * @param {Array<string>} params.pmids - 取得する PMID 配列（最大 100 件チャンク想定）
 * @return {object} { success: boolean, data?: { metadataByPmid, fetchedCount, missingPmids }, message?: string }
 */
function fetchCitationMetadataChunk(params) {
  const safeParams = params || {};
  const rawPmids = Array.isArray(safeParams.pmids) ? safeParams.pmids : [];
  const uniquePmids = [];
  const seen = new Set();
  rawPmids.forEach(function (id) {
    const clean = String(id || "").trim();
    if (/^\d+$/.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      uniquePmids.push(clean);
    }
  });

  if (uniquePmids.length === 0) {
    return {
      success: true,
      data: { metadataByPmid: {}, fetchedCount: 0, missingPmids: [] },
    };
  }

  try {
    const ncbiApiKey = getNcbiApiKey_();

    const fetched = getPaperInfoFromPubMed(uniquePmids.join(","), ncbiApiKey);
    if (fetched === null) {
      return {
        success: false,
        message: buildNcbiFailureMessage(
          "PubMed からの書誌情報取得に失敗しました。時間をおいて再度お試しください。",
          ncbiApiKey,
        ),
      };
    }

    const metadataByPmid = {};
    fetched.forEach(function (paper) {
      const pmid = paper && paper.PMID ? String(paper.PMID).trim() : "";
      if (!pmid) return;
      const urls = buildPaperUrls(paper);
      metadataByPmid[pmid] = {
        PMID: pmid,
        Title: paper.Title || "",
        Authors: paper.Authors || "",
        StructuredAuthors: Array.isArray(paper.StructuredAuthors)
          ? paper.StructuredAuthors
          : [],
        Journal: paper.Journal || "",
        JournalAbbrev: paper.JournalAbbrev || "",
        "Publication Year": paper["Publication Year"] || "",
        Volume: paper.Volume || "",
        Issue: paper.Issue || "",
        Pages: paper.Pages || "",
        ISSN: paper.ISSN || "",
        DOI: paper.DOI || "",
        PMCID: paper.PMCID || "",
        "PubMed URL": urls["PubMed URL"],
        "PMC URL": urls["PMC URL"],
        "DOI URL": urls["DOI URL"],
      };
    });

    const missingPmids = uniquePmids.filter(function (id) {
      return !Object.prototype.hasOwnProperty.call(metadataByPmid, id);
    });

    return {
      success: true,
      data: {
        metadataByPmid: metadataByPmid,
        fetchedCount: Object.keys(metadataByPmid).length,
        missingPmids: missingPmids,
      },
    };
  } catch (err) {
    Logger.log(
      "fetchCitationMetadataChunkでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message: "書誌情報の取得中にエラーが発生しました: " + err.message,
    };
  }
}
