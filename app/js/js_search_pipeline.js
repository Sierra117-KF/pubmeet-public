// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_search_pipeline.js
 * 責務: 検索〜論文取得の段階実行（PMID の探索 → 書誌の取得 → 確定）。検索式による検索と
 *   eLink 芋づる式探索の 2 経路が同じ確定工程（PubMed_Output と Search_History の書き込み）に乗る
 * 依存: js_config.js, js_utils.js（論文 URL の組み立て buildPaperUrls・PMID 抽出）, js_api_ncbi.js, js_settings.js（NCBI API キー・失敗時の文）,
 *   js_search_formula.js（検索式の合成・修正用の指示文・例外の文）, js_search_output.js（PubMed_Output の書き込み・新着由来ラベル）,
 *   js_db.js（保存済み照合）, js_db_history.js（search イベント）
 */

/**
 * [ヘルパー] eFetch で取得した論文へ URL（buildPaperUrls）と、研究デザイン・撤回情報の拡張列の値を付与する
 * （PM_AbstractJa は付けない。確定時の PubMed_Output は常に未翻訳から始まり、訳は検索ページの一括翻訳が後から書く）
 * @param {Array<object>} fetched - getPaperInfoFromPubMed の戻り値
 * @param {string} checkedAt - 撤回情報の確認日（YYYY-MM-DD）
 * @return {Array<object>}
 */
function enrichFetchedPapers(fetched, checkedAt) {
  return (fetched || []).map(function (paper) {
    return Object.assign({}, paper, buildPaperUrls(paper), {
      PM_PubTypes: paper.PM_PubTypes || "",
      PM_RetractionStatus: paper.PM_RetractionStatus || "",
      PM_RetractionCheckedAt: checkedAt,
    });
  });
}

/**
 * [ヘルパー] URL 付与済みの論文を targetPmids の順（関連度順・入力順）に並べ、eFetch が返さなかった PMID を分ける
 * PMID が無い・重複した論文は末尾に回す（捨てない）。要求していない PMID の論文は従来どおり含めない。
 * @param {Array<object>} enriched
 * @param {Array<string>} targetPmids
 * @return {{ papers: Array<object>, missingPmids: Array<string> }}
 */
function orderPapersByPmids(enriched, targetPmids) {
  const byPmid = {};
  const extraOrderless = [];
  (enriched || []).forEach(function (paper) {
    const pid = paper && paper.PMID ? String(paper.PMID).trim() : "";
    if (pid && !byPmid[pid]) {
      byPmid[pid] = paper;
    } else {
      extraOrderless.push(paper);
    }
  });

  const papers = [];
  const missingPmids = [];
  (targetPmids || []).forEach(function (pid) {
    if (byPmid[pid]) {
      papers.push(byPmid[pid]);
    } else {
      missingPmids.push(pid);
    }
  });
  extraOrderless.forEach(function (p) {
    papers.push(p);
  });
  return { papers: papers, missingPmids: missingPmids };
}

/**
 * [ヘルパー] 検索式による検索の共通前処理（DB シート・外部入力の式・API キー・機械フィルタ合成の検証）
 * searchPubMedPmids / finalizePubMedOutputFlow で共有し、
 * 合成最終式・並び順・取得上限が工程間で食い違わないようにする（最終式はクライアントから受け取らず毎回合成し直す）。
 * databaseSheet は任意（空なら保存済み照合をスキップ。指定時はシステムシート・未存在シートを拒否する）。
 *
 * @param {object} safeParams - UI パラメータ
 * @param {string} coreFormula - 確定した中核検索式
 * @param {object} execMeta - { searchModel, searchEffort, origin }
 * @return {{ ok: boolean, response?: object, ctx?: object }}
 */
function prepareComposedSearchContext_(safeParams, coreFormula, execMeta) {
  const dbCheck = prepareDirectPmidContext(safeParams.databaseSheet);
  if (!dbCheck.ok) {
    Logger.log("エラー: 対象データベースシートを使えません: " + dbCheck.response.message);
    return { ok: false, response: dbCheck.response };
  }
  const ss = dbCheck.ctx.ss;
  const dbSheetName = dbCheck.ctx.dbSheetName;
  const dbSheet = dbCheck.ctx.dbSheet;

  const externalCheck = validateExternalFormula(
    coreFormula,
    execMeta && execMeta.searchModel,
  );
  if (!externalCheck.ok) {
    return {
      ok: false,
      response: { success: false, message: externalCheck.message },
    };
  }

  const ncbiApiKey = getNcbiApiKey_();

  const composed = composePubMedFormula(coreFormula, {
    yearPreset: safeParams.yearPreset,
    yearRange: safeParams.yearRange,
    paperType: safeParams.paperType,
    fullTextFree: safeParams.fullTextFree,
    entrezDateFrom: safeParams.entrezDateFrom,
  });
  if (!composed.ok) {
    return { ok: false, response: { success: false, message: composed.message } };
  }

  const deltaBaseSearchId =
    composed.entrezDateFrom && safeParams.deltaBaseSearchId
      ? String(safeParams.deltaBaseSearchId).trim().slice(0, 64)
      : "";
  const originLabel = buildDeltaOriginLabel(
    composed.entrezDateFrom,
    deltaBaseSearchId,
  );
  // effort とプロンプト版は、アプリのモデルで作った式だと分かっているときだけ意味を持つ（外部入力とモデル不明は空にする）
  const searchModel = (execMeta && execMeta.searchModel) || "";
  const isAppGenerated =
    searchModel !== "" && searchModel !== EXTERNAL_FORMULA_MODEL_LABEL;

  return {
    ok: true,
    ctx: {
      ss: ss,
      dbSheetName: dbSheetName,
      dbSheet: dbSheet,
      ncbiApiKey: ncbiApiKey,
      composed: composed,
      sortDef: resolveSearchSort(safeParams.sort),
      origin: (execMeta && execMeta.origin) || "search",
      originLabel: originLabel,
      entrezDateFrom: composed.entrezDateFrom,
      deltaBaseSearchId: deltaBaseSearchId,
      searchModel: searchModel,
      searchEffort: (isAppGenerated && execMeta.searchEffort) || "",
      promptVersion: isAppGenerated ? PROMPT_VERSION : "",
      keywordText: safeParams.keyword ? String(safeParams.keyword).trim() : "",
      authorText: safeParams.author ? String(safeParams.author).trim() : "",
      paperTypeText: safeParams.paperType
        ? String(safeParams.paperType).trim()
        : "",
      fullTextFreeText: safeParams.fullTextFree
        ? String(safeParams.fullTextFree).trim()
        : "",
    },
  };
}

/**
 * [ヘルパー] eSearch の結果から、履歴・応答に使う検索情報だけを取り出す
 * @param {object} searchResult - getPMIDsFromPubMed の戻り値
 * @return {{ totalCount: number, queryTranslation: string, phrasesNotFound: string[], fieldsNotFound: string[], warnings: string[] }}
 */
function buildComposedSearchInfo(searchResult) {
  const r = searchResult || {};
  return {
    totalCount: typeof r.totalCount === "number" ? r.totalCount : 0,
    queryTranslation: r.queryTranslation || "",
    phrasesNotFound: Array.isArray(r.phrasesNotFound) ? r.phrasesNotFound : [],
    fieldsNotFound: Array.isArray(r.fieldsNotFound) ? r.fieldsNotFound : [],
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
  };
}

/**
 * [ヘルパー] 検索結果を確定する（PubMed_Output・Search_History・LAST_SEARCH_META の書き込みはすべてここで行う）
 *
 * 次の順に、1 つの withDocumentLock() の中で行う（別タブの確定と重なっても、3 つが別々の検索を指さないように）。
 *   1. 前回の LAST_SEARCH_META を消す（この後で失敗したとき、消えかけのシートを前回の検索として復元しないように）
 *   2. PubMed_Output をクリアし、論文があれば書き込む
 *   3. Search_History に search イベントを追記する（失敗しても確定は続ける）
 *   4. 書き込みが確定してから、論文があれば新しい LAST_SEARCH_META を保存する
 *
 * シートはロック内で取り直す（実行中に別タブが作成・削除している可能性があるため）。論文があるときはシートが無ければ
 * 作り（出力を飛ばすと、画面には結果が出るのに保存できなくなる）、0 件のときは作らない。
 *
 * 例外は投げない。失敗したときの response.data.outputChanged は、前回の結果に手を付けた後なら true。
 * 画面はこれを見て「変更していません」と案内してよいかを決める（resolvePipelineStopOutcome）。
 *
 * @param {Spreadsheet} ss
 * @param {Array<object>} papers - 出力する論文（URL・拡張列付き。0 件なら空配列）
 * @param {object} historyEvent - Search_History の行データ（searchId と eventType はここで付ける）。
 *   databaseSheet / origin / originLabel / keyword は LAST_SEARCH_META にも使う
 * @return {{ ok: boolean, searchId?: string, response?: object }} 失敗時は response をそのまま画面へ返す
 */
function commitSearchOutput(ss, papers, historyEvent) {
  let outputChanged = false;
  try {
    const searchId = generateSearchId(getSpreadsheetTimeZoneSafe(ss));
    const writeResult = withDocumentLock(function () {
      const outputSheet =
        papers.length > 0
          ? ensurePubMedOutputSheet(ss)
          : ss.getSheetByName(SHEET_NAMES.OUTPUT);
      outputChanged = true;
      clearLastSearchMeta();
      if (outputSheet) clearPubMedOutputSheet(outputSheet);
      if (papers.length > 0) displayPubMedDataToSheet(papers, outputSheet);
      try {
        appendSearchHistoryEventUnlocked(
          ss,
          Object.assign({}, historyEvent, {
            searchId: searchId,
            eventType: "search",
          }),
        );
      } catch (histErr) {
        Logger.log("Search_History への追記に失敗（処理は続行）: " + histErr);
      }
      SpreadsheetApp.flush();
      if (papers.length > 0) {
        // ScriptProperties には軽量参照情報のみを保存（長文の検索式・QueryTranslation は Search_History に正本を置く）
        saveLastSearchMeta({
          searchId: searchId,
          databaseSheet: historyEvent.databaseSheet,
          origin: historyEvent.origin,
          originLabel: historyEvent.originLabel,
          count: papers.length,
          firstPmid: papers[0].PMID ? String(papers[0].PMID).trim() : "",
          keyword: historyEvent.keyword,
        });
      }
      return { success: true };
    });
    if (!writeResult.success) {
      return {
        ok: false,
        response: {
          success: false,
          data: { outputChanged: outputChanged },
          message: writeResult.message,
        },
      };
    }
    return { ok: true, searchId: searchId };
  } catch (err) {
    Logger.log(
      "commitSearchOutputでエラー (outputChanged=" +
        outputChanged +
        "): " +
        err +
        "\nStack: " +
        err.stack,
    );
    return {
      ok: false,
      response: {
        success: false,
        data: { outputChanged: outputChanged },
        message: formatSearchUnexpectedError(err),
      },
    };
  }
}

/**
 * [ヘルパー] 検索式による検索の Search_History 行データを組み立てる（searchId と eventType は commitSearchOutput が付ける）
 * @param {object} ctx - prepareComposedSearchContext_ の ctx
 * @param {object} info - buildComposedSearchInfo の戻り値
 * @param {number} fetchedCount
 * @param {number} omittedCount
 * @return {object}
 */
function buildComposedSearchHistoryPayload(ctx, info, fetchedCount, omittedCount) {
  return {
    databaseSheet: ctx.dbSheetName,
    origin: ctx.origin,
    originLabel: ctx.originLabel || "",
    keyword: ctx.keywordText,
    author: ctx.authorText,
    yearRange: ctx.composed.dateFilterSkipped
      ? "式内で直接指定"
      : ctx.composed.yearSpec.rangeText,
    paperType: ctx.paperTypeText,
    fullTextFree: ctx.fullTextFreeText,
    sort: ctx.sortDef.value,
    maxResults: PUBMED_MAX_RESULTS,
    coreFormula: ctx.composed.coreFormula,
    finalFormula: ctx.composed.finalFormula,
    queryTranslation: info.queryTranslation,
    totalCount: info.totalCount,
    fetchedCount: fetchedCount,
    omittedCount: omittedCount,
    searchModel: ctx.searchModel,
    searchEffort: ctx.searchEffort,
    promptVersion: ctx.promptVersion,
  };
}

/**
 * [ヘルパー] 検索式による検索の応答 data の共通部分を組み立てる
 * @param {object} ctx - prepareComposedSearchContext_ の ctx
 * @param {object} info - buildComposedSearchInfo の戻り値
 * @param {object} extra - searchId / papers / totalCount / fetchedCount / omittedCount / savedPmids など
 * @return {object}
 */
function buildComposedSearchResponseData(ctx, info, extra) {
  return Object.assign(
    {
      origin: ctx.origin,
      originLabel: ctx.originLabel || "",
      entrezDateFrom: ctx.entrezDateFrom || "",
      deltaBaseSearchId: ctx.deltaBaseSearchId || "",
      coreFormula: ctx.composed.coreFormula,
      finalFormula: ctx.composed.finalFormula,
      formula: ctx.composed.finalFormula,
      queryTranslation: info.queryTranslation,
      phrasesNotFound: info.phrasesNotFound,
      fieldsNotFound: info.fieldsNotFound,
      warnings: info.warnings,
      sort: ctx.sortDef.value,
      sortLabel: ctx.sortDef.label,
      yearPreset: ctx.composed.yearSpec.preset,
      yearRange: ctx.composed.yearSpec.rangeText,
      dateFilterSkipped: ctx.composed.dateFilterSkipped,
      appliedFilters: ctx.composed.appliedFilters,
      searchModel: ctx.searchModel,
      searchEffort: ctx.searchEffort,
    },
    extra || {},
  );
}

/**
 * [ヘルパー] 取得 0 件で検索を確定する（PubMed_Output をクリアし、Search_History に 0 件の search イベントを残す）
 * 0 件も「検索した事実」として検索履歴に記録し、前回の LAST_SEARCH_META は消す。
 * @param {object} ctx - prepareComposedSearchContext_ の ctx
 * @param {object} info - buildComposedSearchInfo の戻り値
 * @param {object} opts - { totalCount, omittedCount, missingPmids, message }
 * @return {object} { success, data, message }。確定できなければ commitSearchOutput の失敗の応答
 */
function finalizeEmptyComposedSearch(ctx, info, opts) {
  const o = opts || {};
  const omittedCount = typeof o.omittedCount === "number" ? o.omittedCount : 0;
  const commit = commitSearchOutput(
    ctx.ss,
    [],
    buildComposedSearchHistoryPayload(ctx, info, 0, omittedCount),
  );
  if (!commit.ok) return commit.response;
  return {
    success: true,
    data: buildComposedSearchResponseData(ctx, info, {
      searchId: commit.searchId,
      papers: [],
      totalCount: typeof o.totalCount === "number" ? o.totalCount : 0,
      fetchedCount: 0,
      omittedCount: omittedCount,
      missingPmids: Array.isArray(o.missingPmids) ? o.missingPmids : [],
      savedPmids: [],
    }),
    message: o.message || "検索条件に一致する論文が見つかりませんでした。",
  };
}

/**
 * [ヘルパー] 取得した論文で検索を確定する
 * PMC 二重チェック（全文フリー=pmc のとき PMCID が無い論文を除外）→ 保存済み PMID 照合 → 書き込み（commitSearchOutput）。
 * 照合を先に行うのは、書き込みが済んだ後の読み取りエラーで、確定済みの検索を失敗と返さないため。
 * finalizePubMedOutputFlow（段階実行の最終工程）から呼ぶ。
 *
 * @param {object} ctx - prepareComposedSearchContext_ の ctx
 * @param {object} info - buildComposedSearchInfo の戻り値
 * @param {Array<object>} allFetchedPapers - URL・拡張列付きの取得論文（PMC 除外前）
 * @param {object} [opts]
 * @param {boolean} [opts.includePapers=true] - false なら data.papers を返さず、残した論文の添字 data.keptIndices を返す
 * @param {Array<string>} [opts.missingPmids] - eFetch が書誌を返さなかった PMID（取得上限による未取得とは分けて数える）
 * @return {object} { success, data?, message? }
 */
function finalizeComposedSearchOutput(ctx, info, allFetchedPapers, opts) {
  const o = opts || {};
  const includePapers = o.includePapers !== false;
  const fetchedList = Array.isArray(allFetchedPapers) ? allFetchedPapers : [];
  const missingPmids = Array.isArray(o.missingPmids) ? o.missingPmids : [];
  const fullTextFilter = ctx.composed.fullTextFilter;
  const totalCount = info.totalCount;

  let keptIndices = fetchedList.map(function (_p, i) {
    return i;
  });
  if (fullTextFilter && fullTextFilter.requirePmcId) {
    keptIndices = keptIndices.filter(function (i) {
      const paper = fetchedList[i];
      return !!(paper && paper.PMCID && String(paper.PMCID).trim() !== "");
    });
  }
  const papers = keptIndices.map(function (i) {
    return fetchedList[i];
  });
  const excludedNoPmcCount = fetchedList.length - papers.length;
  if (excludedNoPmcCount > 0) {
    Logger.log("PMC ID なしの論文 " + excludedNoPmcCount + " 件を除外しました。");
  }

  // 未取得件数（上限超過）は、取得を試みた件数の残り。書誌を取得できなかった PMID を含めると、上限による打ち切りに見えてしまう
  const requestedCount = fetchedList.length + missingPmids.length;
  const omittedCount = Math.max(0, totalCount - requestedCount);

  if (papers.length === 0) {
    const isPmcFilteredEmpty = excludedNoPmcCount > 0;
    Logger.log(
      isPmcFilteredEmpty
        ? "PMC 二重チェック後 0 件。"
        : "eFetch 結果 0 件のため空検索として確定。",
    );
    const emptyRes = finalizeEmptyComposedSearch(ctx, info, {
      totalCount: totalCount,
      omittedCount: omittedCount,
      missingPmids: missingPmids,
      message: isPmcFilteredEmpty
        ? "PMCで全文無料公開されている論文が見つかりませんでした。"
        : "検索条件に一致する論文情報を取得できませんでした。",
    });
    if (emptyRes.success && !includePapers) {
      delete emptyRes.data.papers;
      emptyRes.data.keptIndices = [];
    }
    return emptyRes;
  }

  Logger.log(
    `取得した論文数: ${papers.length} / 総ヒット数: ${totalCount} / 未取得: ${omittedCount} / 書誌なし: ${missingPmids.length}`,
  );

  const savedPmids = ctx.dbSheet
    ? filterSavedPmidsForPapers(papers, collectDatabasePmids(ctx.dbSheet))
    : [];

  const commit = commitSearchOutput(
    ctx.ss,
    papers,
    buildComposedSearchHistoryPayload(ctx, info, papers.length, omittedCount),
  );
  if (!commit.ok) return commit.response;

  const notes = [];
  if (omittedCount > 0) {
    notes.push(
      `全${totalCount.toLocaleString()}件のうち、${ctx.sortDef.label}の上位${requestedCount}件を対象に取得しました（残り${omittedCount.toLocaleString()}件は未取得）。`,
    );
  }
  if (missingPmids.length > 0) {
    notes.push(formatMissingPmidsNote(missingPmids.length));
  }
  if (excludedNoPmcCount > 0) {
    notes.push(`PMC IDが確認できない${excludedNoPmcCount}件を除外しました。`);
  }

  const extra = {
    searchId: commit.searchId,
    totalCount: totalCount,
    fetchedCount: papers.length,
    omittedCount: omittedCount,
    excludedNoPmcCount: excludedNoPmcCount,
    missingPmids: missingPmids,
    savedPmids: savedPmids,
  };
  if (includePapers) {
    extra.papers = papers;
  } else {
    extra.keptIndices = keptIndices;
  }
  return {
    success: true,
    data: buildComposedSearchResponseData(ctx, info, extra),
    message: notes.join(" "),
  };
}

/**
 * [ヘルパー] eFetch が書誌を返さなかった PMID があるときの案内文（検索・eLink 探索で共通）
 * @param {number} count
 * @return {string}
 */
function formatMissingPmidsNote(count) {
  return `PubMed で書誌を取得できなかった PMID が ${count} 件ありました。`;
}

// ============================================================
// eLink 芋づる式探索（PubMed_Output 統一フロー）
// ============================================================

/**
 * [ヘルパー] eLink 探索の対象 DB シート（任意）を検証する
 * @param {string} databaseSheet - 対象 DB シート名（空なら保存済み照合をしない）
 * @return {{ ok: boolean, response?: object, ctx?: { ss, dbSheetName, dbSheet } }}
 */
function prepareDirectPmidContext(databaseSheet) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dbSheetName = databaseSheet ? String(databaseSheet).trim() : "";

  let dbSheet = null;
  if (dbSheetName) {
    if (isSystemSheetName(dbSheetName)) {
      return {
        ok: false,
        response: {
          success: false,
          message: `「${dbSheetName}」はシステム用シートのため対象に指定できません。`,
        },
      };
    }
    dbSheet = ss.getSheetByName(dbSheetName);
    if (!dbSheet) {
      return {
        ok: false,
        response: {
          success: false,
          message:
            "指定されたデータベースシート「" + dbSheetName + "」が見つかりません。",
        },
      };
    }
  }
  return {
    ok: true,
    ctx: {
      ss: ss,
      dbSheetName: dbSheetName,
      dbSheet: dbSheet,
    },
  };
}

/**
 * [ヘルパー] eLink 探索の結果を PubMed_Output へ確定する
 * 保存済み照合を先に行い、PubMed_Output・Search_History・LAST_SEARCH_META は commitSearchOutput でまとめて書く。
 * 取得論文が 0 件のときは既存の PubMed_Output / LAST_SEARCH_META を破壊しない。
 * finalizePubMedOutputFlow（段階実行の最終工程）から呼ぶ。
 *
 * @param {object} dctx - prepareDirectPmidContext の ctx
 * @param {object} opts
 * @param {string} opts.origin - "elink_similar" | "elink_citedin" | "elink_refs"
 * @param {string} opts.originLabel - Search Word / 由来詳細ラベル（取得件数を反映済みのもの）
 * @param {Array<object>} opts.papers - URL・拡張列付きの取得論文（表示順）
 * @param {Array<string>} opts.missingPmids - eFetch が返さなかった PMID
 * @param {number} opts.inputCount - 入力（または eLink で見つかった）PMID の総数
 * @param {number} opts.omittedCount - 上限超過で取得しなかった件数
 * @param {string} [opts.emptyMessage] - 0 件時のメッセージ
 * @param {boolean} [opts.includePapers=true] - false なら data.papers を返さない
 * @return {object} { success, data?, message? }
 */
function finalizeDirectPmidOutput(dctx, opts) {
  const o = opts || {};
  const origin = o.origin ? String(o.origin).trim().toLowerCase() : "";
  const originLabel = o.originLabel ? String(o.originLabel).trim() : "";
  const papers = Array.isArray(o.papers) ? o.papers : [];
  const missingPmids = Array.isArray(o.missingPmids) ? o.missingPmids : [];
  const inputCount = typeof o.inputCount === "number" ? o.inputCount : papers.length;
  const omittedCount = typeof o.omittedCount === "number" ? o.omittedCount : 0;
  const includePapers = o.includePapers !== false;
  const dbSheetName = dctx.dbSheetName;

  // Search_History の整合（総数 === 取得件数 + 上限超過未取得件数）を保つため、
  // 未存在 PMID（missingPmids）は totalCount から除き、別途 inputCount / missingPmids として返す
  const effectiveTotalCount = papers.length + omittedCount;

  if (papers.length === 0) {
    const emptyData = {
      searchId: "",
      origin: origin,
      originLabel: originLabel,
      inputCount: inputCount,
      totalCount: 0,
      fetchedCount: 0,
      omittedCount: omittedCount,
      missingPmids: missingPmids,
      savedPmids: [],
      databaseSheet: dbSheetName,
    };
    if (includePapers) emptyData.papers = [];
    return {
      success: true,
      data: emptyData,
      message:
        o.emptyMessage ||
        "該当する論文が PubMed で見つかりませんでした。",
    };
  }

  const savedPmids = dctx.dbSheet
    ? filterSavedPmidsForPapers(papers, collectDatabasePmids(dctx.dbSheet))
    : [];

  // 検索式による検索ではないので、キーワードや検索式の列は空にする（由来は origin / originLabel に分けて残す）
  const commit = commitSearchOutput(dctx.ss, papers, {
    databaseSheet: dbSheetName,
    origin: origin,
    originLabel: originLabel,
    keyword: "",
    author: "",
    yearRange: "",
    paperType: "",
    fullTextFree: "",
    sort: "",
    maxResults: PUBMED_MAX_RESULTS,
    coreFormula: "",
    finalFormula: "",
    queryTranslation: "",
    totalCount: effectiveTotalCount,
    fetchedCount: papers.length,
    omittedCount: omittedCount,
    searchModel: "",
    searchEffort: "",
    promptVersion: "",
  });
  if (!commit.ok) return commit.response;

  const notes = [];
  if (omittedCount > 0) {
    if (origin === "elink_similar") {
      notes.push(
        `全${effectiveTotalCount.toLocaleString()}件のうち関連度順の上位${papers.length}件のみ取得しました（残り${omittedCount.toLocaleString()}件は未取得）。`,
      );
    } else {
      notes.push(
        `全${effectiveTotalCount.toLocaleString()}件のうち${papers.length}件のみ取得しました（上限${PUBMED_MAX_RESULTS}件で打ち切り、残り${omittedCount.toLocaleString()}件は未取得）。`,
      );
    }
  }
  if (missingPmids.length > 0) {
    notes.push(formatMissingPmidsNote(missingPmids.length));
  }

  const data = {
    searchId: commit.searchId,
    origin: origin,
    originLabel: originLabel,
    inputCount: inputCount,
    totalCount: effectiveTotalCount,
    fetchedCount: papers.length,
    omittedCount: omittedCount,
    missingPmids: missingPmids,
    savedPmids: savedPmids,
    databaseSheet: dbSheetName,
  };
  if (includePapers) data.papers = papers;
  return { success: true, data: data, message: notes.join(" ") };
}

/**
 * [ヘルパー] eLink 探索の入力（起点 PMID・モード・DB シート・API キー）を検証する
 * searchRelatedPmids から呼ぶ。
 * @param {object} safeParams
 * @return {{ ok: boolean, response?: object, cleanPmid?: string, modeDef?: object, dbSheetName?: string, apiKey?: string }}
 */
function resolveRelatedSearchRequest_(safeParams) {
  const rawPmid = String(safeParams.pmid || "").trim();
  const cleanPmid = /^\d+$/.test(rawPmid) ? rawPmid : extractPmidFromUrl(rawPmid);
  if (!cleanPmid) {
    return {
      ok: false,
      response: {
        success: false,
        message: "関連論文の探索対象となる有効な PMID が指定されていません。",
      },
    };
  }

  const modeDef = resolveElinkMode(safeParams.mode || safeParams.linkName);
  if (!modeDef) {
    return {
      ok: false,
      response: {
        success: false,
        message:
          "探索モードの指定が正しくありません（類似論文・被引用論文・参考文献のいずれかを指定してください）。",
      },
    };
  }

  // eLink 通信前に DB シートの妥当性を検証して無駄な API 呼び出しを防ぐ
  const dbCheck = prepareDirectPmidContext(safeParams.databaseSheet);
  if (!dbCheck.ok) return { ok: false, response: dbCheck.response };

  const ncbiApiKey = getNcbiApiKey_();

  return {
    ok: true,
    cleanPmid: cleanPmid,
    modeDef: modeDef,
    dbSheetName: dbCheck.ctx.dbSheetName,
    apiKey: ncbiApiKey,
  };
}

/**
 * [ヘルパー] eLink 探索の 0 件時メッセージ
 * @param {string} cleanPmid
 * @param {object} modeDef - ELINK_MODES の定義
 * @return {string}
 */
function buildElinkEmptyMessage(cleanPmid, modeDef) {
  return (
    `PMID:${cleanPmid} の${modeDef.label}は PubMed 上で見つかりませんでした。` +
    (modeDef.mode === "citedin" || modeDef.mode === "refs"
      ? "PubMed に登録されている引用情報だけを探すため、実際には引用や参考文献があっても 0 件になることがあります。"
      : "")
  );
}

// ============================================================
// 段階実行（画面から工程ごとに呼び、右下カードに進捗を出す）
//   searchPubMedPmids / searchRelatedPmids → fetchPapersChunkByPmids（50 件ずつ）→ finalizePubMedOutputFlow
//   途中で中断しても、finalizePubMedOutputFlow を呼ぶまでは PubMed_Output と Search_History を変更しない
// ============================================================

/**
 * [UI呼び出し用] 確定した中核検索式＋UIフィルタで eSearch を行い、PMID 一覧と検索情報を返す（段階実行の PMID 探索工程）
 * 1 件以上ヒットしたときは PubMed_Output に触れない。0 件のときだけ、PubMed_Output のクリアと
 * Search_History への 0 件記録をこの工程で行い、data.finalizedEmpty = true で返す（以降の工程は不要）。
 *
 * @param {object} params - coreFormula, keyword, author, yearPreset, yearRange,
 *   paperType, fullTextFree, entrezDateFrom, deltaBaseSearchId, sort, searchModel, searchEffort,
 *   databaseSheet（任意。指定時のみ保存済み照合を行う）
 *   （取得上限はクライアントから受け取らず、常に PUBMED_MAX_RESULTS を使う）
 * @return {object} { success, data?: { pmids, finalizedEmpty, totalCount, queryTranslation, chatRefinePrompt, ... }, message? }
 */
function searchPubMedPmids(params) {
  const safeParams = params || {};
  Logger.log("searchPubMedPmids 開始");
  try {
    const coreFormula = safeParams.coreFormula
      ? String(safeParams.coreFormula).trim()
      : "";
    if (!coreFormula) {
      return { success: false, message: "実行する検索式が入力されていません。" };
    }
    const prep = prepareComposedSearchContext_(safeParams, coreFormula, {
      searchModel: safeParams.searchModel ? String(safeParams.searchModel).trim() : "",
      searchEffort: safeParams.searchEffort
        ? String(safeParams.searchEffort).trim()
        : "",
      origin: "search",
    });
    if (!prep.ok) return prep.response;
    const ctx = prep.ctx;

    const searchResult = getPMIDsFromPubMed(
      ctx.composed.finalFormula,
      ctx.ncbiApiKey,
      {
        retmax: PUBMED_MAX_RESULTS,
        sort: ctx.sortDef.value,
      },
    );
    if (searchResult === null) {
      return {
        success: false,
        message: buildNcbiFailureMessage(
          "PubMedでのPMID取得に失敗しました。検索式や NCBI APIキー（設定している場合）を確認してください。",
          ctx.ncbiApiKey,
        ),
      };
    }
    const info = buildComposedSearchInfo(searchResult);
    // 件数確認のときと件数や警告が変わっていることがあるので、この検索の結果から作り直す
    const chatRefinePrompt = buildChatRefinePromptForResult(
      ctx.composed,
      searchResult,
      safeParams,
    );

    if (searchResult.pmids === "") {
      Logger.log("searchPubMedPmids: PMID取得ゼロ件。");
      const emptyRes = finalizeEmptyComposedSearch(ctx, info, {
        totalCount: 0,
        omittedCount: 0,
      });
      if (!emptyRes.success) return emptyRes;
      emptyRes.data.pmids = [];
      emptyRes.data.finalizedEmpty = true;
      emptyRes.data.searchModel = ctx.searchModel;
      emptyRes.data.searchEffort = ctx.searchEffort;
      emptyRes.data.databaseSheet = ctx.dbSheetName;
      emptyRes.data.chatRefinePrompt = chatRefinePrompt;
      return emptyRes;
    }

    const pmids = String(searchResult.pmids)
      .split(",")
      .map(function (id) {
        return id.trim();
      })
      .filter(function (id) {
        return id !== "";
      });
    Logger.log(
      `searchPubMedPmids 完了: 総ヒット=${info.totalCount}, 取得対象=${pmids.length}件`,
    );
    return {
      success: true,
      data: buildComposedSearchResponseData(ctx, info, {
        pmids: pmids,
        finalizedEmpty: false,
        totalCount: info.totalCount,
        searchModel: ctx.searchModel,
        searchEffort: ctx.searchEffort,
        databaseSheet: ctx.dbSheetName,
        chunkSize: EFETCH_UI_CHUNK_SIZE,
        chatRefinePrompt: chatRefinePrompt,
      }),
    };
  } catch (err) {
    Logger.log("searchPubMedPmidsでエラー: " + err + "\nStack: " + err.stack);
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * [UI呼び出し用] eLink で関連論文の PMID 一覧だけを取得する（段階実行の PMID 探索工程。シートは変更しない）
 * @param {object} params - pmid（PMID または PubMed URL）, mode（"similar" | "citedin" | "refs"）または linkName, databaseSheet（任意）
 * @return {object} { success, data?: { seedPmid, mode, origin, originLabel, pmids, inputCount, omittedCount, emptyMessage, databaseSheet, chunkSize }, message? }
 */
function searchRelatedPmids(params) {
  const safeParams = params || {};
  Logger.log(
    "searchRelatedPmids 開始: pmid=" +
      safeParams.pmid +
      ", mode=" +
      (safeParams.mode || safeParams.linkName || ""),
  );
  try {
    const req = resolveRelatedSearchRequest_(safeParams);
    if (!req.ok) return req.response;

    const linked = getLinkedPmidsFromPubMed(
      req.cleanPmid,
      req.modeDef.linkName,
      req.apiKey,
    );
    if (linked === null) {
      return {
        success: false,
        message: buildNcbiFailureMessage(
          "PubMed eLink API からの関連論文取得に失敗しました。通信状況や NCBI API キー（設定している場合）を確認して再度お試しください。",
          req.apiKey,
        ),
      };
    }

    const allPmids = Array.isArray(linked.pmids) ? linked.pmids : [];
    const targetPmids = allPmids.slice(0, PUBMED_MAX_RESULTS);
    return {
      success: true,
      data: {
        seedPmid: req.cleanPmid,
        mode: req.modeDef.mode,
        origin: req.modeDef.origin,
        originLabel: `${req.modeDef.originLabelPrefix}${req.cleanPmid}`,
        pmids: targetPmids,
        inputCount: allPmids.length,
        omittedCount: Math.max(0, allPmids.length - targetPmids.length),
        emptyMessage: buildElinkEmptyMessage(req.cleanPmid, req.modeDef),
        databaseSheet: req.dbSheetName,
        chunkSize: EFETCH_UI_CHUNK_SIZE,
      },
    };
  } catch (err) {
    Logger.log("searchRelatedPmidsでエラー: " + err + "\nStack: " + err.stack);
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * [UI呼び出し用] 指定 PMID の書誌を eFetch で取得し、URL・拡張列を付けて返す（段階実行の書誌チャンク取得工程）
 * **シートへの書き込みは一切しない**（途中で中断しても PubMed_Output / Search_History は汚れない）。
 * 返す論文は入力 PMID の順に並べ、eFetch が返さなかった PMID は missingPmids に入れる。
 *
 * @param {object} params
 * @param {Array<string>} params.pmids - 取得する PMID（最大 NCBI_CONFIG.EFETCH_CHUNK_SIZE 件。画面からは EFETCH_UI_CHUNK_SIZE 件ずつ）
 * @return {object} { success, data?: { papers, missingPmids }, message? }
 */
function fetchPapersChunkByPmids(params) {
  const safeParams = params || {};
  const rawPmids = Array.isArray(safeParams.pmids) ? safeParams.pmids : [];
  const pmids = [];
  const seen = new Set();
  rawPmids.forEach(function (id) {
    const clean = String(id === null || id === undefined ? "" : id).trim();
    if (/^\d+$/.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      pmids.push(clean);
    }
  });
  if (pmids.length === 0) {
    return { success: false, message: "取得する PMID が指定されていません。" };
  }
  if (pmids.length > NCBI_CONFIG.EFETCH_CHUNK_SIZE) {
    return {
      success: false,
      message: `1 回に取得できるのは ${NCBI_CONFIG.EFETCH_CHUNK_SIZE} 件までです。`,
    };
  }

  try {
    const ncbiApiKey = getNcbiApiKey_();

    Logger.log(`fetchPapersChunkByPmids 開始: ${pmids.length}件`);
    const fetched = getPaperInfoFromPubMed(pmids.join(","), ncbiApiKey);
    if (fetched === null) {
      return {
        success: false,
        message: buildNcbiFailureMessage(
          "PubMedでの論文詳細情報の取得に失敗しました。NCBIサーバーが一時的に不安定か、APIキー（設定している場合）に問題がある可能性があります。",
          ncbiApiKey,
        ),
      };
    }
    const checkedAt = normalizeSheetDateString(
      new Date(),
      getSpreadsheetTimeZoneSafe(SpreadsheetApp.getActiveSpreadsheet()),
      "yyyy-MM-dd",
    );
    const ordered = orderPapersByPmids(enrichFetchedPapers(fetched, checkedAt), pmids);
    Logger.log(
      `fetchPapersChunkByPmids 完了: 取得=${ordered.papers.length}件, 未返却=${ordered.missingPmids.length}件`,
    );
    return {
      success: true,
      data: { papers: ordered.papers, missingPmids: ordered.missingPmids },
    };
  } catch (err) {
    Logger.log(
      "fetchPapersChunkByPmidsでエラー: " + err + "\nStack: " + err.stack,
    );
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}

/**
 * finalizePubMedOutputFlow が受け取る論文のキー（シート出力・保存済み照合・URL の組み立て直しに必要なものだけ）。
 * PM_AbstractJa は含めない: 確定のたびに clearPubMedOutputSheet で最終列まで消すので、新しい検索結果は未翻訳から始まる
 */
const FINALIZE_PAPER_TEXT_KEYS = [
  "Title",
  "Abstract",
  "Publication Year",
  "Journal",
  "Authors",
  "PMID",
  "PMCID",
  "DOI",
  "PM_PubTypes",
  "PM_RetractionCheckedAt",
];

/** PM_RetractionStatus として受け付ける値（それ以外は "" にする） */
const FINALIZE_RETRACTION_STATUSES = ["retracted", "concern", "retraction_notice"];

/**
 * [ヘルパー] クライアントから送られた論文配列を、シート出力に必要なキーだけの安全なオブジェクトへ正規化する
 * - URL 列（PubMed / PMC / DOI URL）はクライアントの値を使わず buildPaperUrls() で組み立て直す
 *   （URL 列は数式化防御の対象外なので、"=" で始まる値をそのまま書かせない）
 * - 文字列・数値以外の値は "" にする。件数は PUBMED_MAX_RESULTS まで
 * @param {any} rawPapers
 * @return {{ ok: boolean, papers?: Array<object>, message?: string }}
 */
function normalizeFinalizePapers(rawPapers) {
  if (!Array.isArray(rawPapers)) {
    return { ok: false, message: "確定する論文データがありません。" };
  }
  if (rawPapers.length > PUBMED_MAX_RESULTS) {
    return {
      ok: false,
      message: `一度に確定できる論文は ${PUBMED_MAX_RESULTS} 件までです。`,
    };
  }
  const papers = rawPapers.map(function (raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const paper = {};
    FINALIZE_PAPER_TEXT_KEYS.forEach(function (key) {
      const v = src[key];
      paper[key] =
        typeof v === "string" || typeof v === "number" ? String(v) : "";
    });
    const status = String(src.PM_RetractionStatus || "").trim();
    paper.PM_RetractionStatus =
      FINALIZE_RETRACTION_STATUSES.indexOf(status) !== -1 ? status : "";
    return Object.assign(paper, buildPaperUrls(paper));
  });
  return { ok: true, papers: papers };
}

/**
 * [ヘルパー] クライアントから送られた「書誌を取得できなかった PMID」を、数字だけの文字列の配列にそろえる（重複は除く）
 * @param {any} rawPmids
 * @return {Array<string>} 件数は PUBMED_MAX_RESULTS まで
 */
function normalizeMissingPmids(rawPmids) {
  if (!Array.isArray(rawPmids)) return [];
  const pmids = rawPmids
    .map(function (id) {
      return String(id === null || id === undefined ? "" : id).trim();
    })
    .filter(function (id) {
      return /^\d+$/.test(id);
    });
  return Array.from(new Set(pmids)).slice(0, PUBMED_MAX_RESULTS);
}

/**
 * [ヘルパー] 0 以上の整数に変換する（変換できなければ fallback）
 * @param {any} value
 * @param {number} fallback
 * @return {number}
 */
function toNonNegativeInt(value, fallback) {
  const n = parseInt(value, 10);
  return isNaN(n) || n < 0 ? fallback : n;
}

/**
 * [UI呼び出し用] 段階実行で集めた論文を PubMed_Output へ確定する（段階実行の最終工程）
 * PMC 二重チェックと保存済み照合を確定処理のヘルパー（finalizeComposedSearchOutput / finalizeDirectPmidOutput）で行い、
 * シート・履歴・LAST_SEARCH_META への書き込みはどちらも commitSearchOutput にまとめる。
 *
 * - origin = "search": 合成最終式・並び順・取得上限・PMC 条件はクライアントから受け取らず、coreFormula と UI フィルタから
 *   サーバーで合成し直す（Search_History の正本がクライアントの値に左右されないように）。
 *   totalCount / queryTranslation / 警告は searchPubMedPmids の応答をそのまま送ってもらう
 * - missingPmids は、fetchPapersChunkByPmids の応答の missingPmids を全バッチ分まとめたもの（どちらの origin でも送る）
 * - origin = "elink_*": 由来ラベルは seedPmid とモードから作り直す。inputCount / omittedCount は searchRelatedPmids の応答
 * - 応答に論文本文は含めない（クライアントが取得済みの論文を使う）。origin = "search" は残した論文の添字 data.keptIndices を返す
 *
 * @param {object} params
 * @param {string} params.origin - "search" | "elink_similar" | "elink_citedin" | "elink_refs"
 * @param {Array<object>} params.papers - 取得した論文（stripPaperForSheetFinalize で軽量化したもの。表示順）
 * @param {Array<string>} [params.missingPmids] - 書誌を取得できなかった PMID
 * @param {string} [params.databaseSheet] - 対象 DB シート（任意。指定時のみ保存済み照合を行う）
 * @return {object} { success, data?, message? }。前回の結果に手を付けた後の失敗では data.outputChanged = true
 */
function finalizePubMedOutputFlow(params) {
  const safeParams = params || {};
  const origin = String(safeParams.origin || "search").trim().toLowerCase();
  Logger.log("finalizePubMedOutputFlow 開始: origin=" + origin);
  try {
    const normalized = normalizeFinalizePapers(safeParams.papers);
    if (!normalized.ok) return { success: false, message: normalized.message };
    const papers = normalized.papers;
    const missingPmids = normalizeMissingPmids(safeParams.missingPmids);

    if (origin === "search") {
      const coreFormula = safeParams.coreFormula
        ? String(safeParams.coreFormula).trim()
        : "";
      if (!coreFormula) {
        return { success: false, message: "実行した検索式が指定されていません。" };
      }
      const prep = prepareComposedSearchContext_(safeParams, coreFormula, {
        searchModel: safeParams.searchModel
          ? String(safeParams.searchModel).trim()
          : "",
        searchEffort: safeParams.searchEffort
          ? String(safeParams.searchEffort).trim()
          : "",
        origin: "search",
      });
      if (!prep.ok) return prep.response;
      const info = buildComposedSearchInfo({
        totalCount: Math.max(
          papers.length + missingPmids.length,
          toNonNegativeInt(safeParams.totalCount, papers.length),
        ),
        queryTranslation: String(safeParams.queryTranslation || ""),
        phrasesNotFound: safeParams.phrasesNotFound,
        fieldsNotFound: safeParams.fieldsNotFound,
        warnings: safeParams.warnings,
      });
      return finalizeComposedSearchOutput(prep.ctx, info, papers, {
        includePapers: false,
        missingPmids: missingPmids,
      });
    }

    const modeDef = resolveElinkMode(origin);
    const seedPmid = String(safeParams.seedPmid || "").trim();
    if (!modeDef || modeDef.origin !== origin) {
      return { success: false, message: "検索結果の由来の指定が正しくありません。" };
    }
    if (!/^\d+$/.test(seedPmid)) {
      return {
        success: false,
        message: "関連論文の起点となる PMID が指定されていません。",
      };
    }
    const originLabel = `${modeDef.originLabelPrefix}${seedPmid}`;

    const prep = prepareDirectPmidContext(safeParams.databaseSheet);
    if (!prep.ok) return prep.response;
    const omittedCount = toNonNegativeInt(safeParams.omittedCount, 0);
    const inputCount = Math.max(
      papers.length + missingPmids.length + omittedCount,
      toNonNegativeInt(safeParams.inputCount, 0),
    );
    return finalizeDirectPmidOutput(prep.ctx, {
      origin: origin,
      originLabel: originLabel,
      papers: papers,
      missingPmids: missingPmids,
      inputCount: inputCount,
      omittedCount: omittedCount,
      emptyMessage: safeParams.emptyMessage
        ? String(safeParams.emptyMessage).slice(0, 300)
        : "",
      includePapers: false,
    });
  } catch (err) {
    Logger.log(
      "finalizePubMedOutputFlowでエラー: " + err + "\nStack: " + err.stack,
    );
    return { success: false, message: formatSearchUnexpectedError(err) };
  }
}
