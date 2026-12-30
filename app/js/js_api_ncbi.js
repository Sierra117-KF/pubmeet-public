// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_api_ncbi.js
 * 責務: NCBI API（PubMed）との通信・XMLパース処理（シートは触らない）
 * 依存: js_config.js の PUBMED_MAX_RESULTS / NCBI_CONFIG
 *       js_utils.js の fetchWithRetry()
 */

/**
 * 直近の NCBI 呼び出しが HTTP エラーで終わったときのステータスコード（成功・通信例外・未呼び出しは 0）
 *
 * API 層は失敗をすべて null で返すため、UI 関数が 429（アクセス過多）を見分けるための補助。
 * fetchNcbiEndpoint() が呼び出しのたびに 0 へ戻してから記録する（失敗した呼び出しはその場で null を返すので、
 * 失敗の直後に読めば失敗した呼び出しのコードになる）。GAS のグローバル変数は実行ごとに初期化される。
 * @type {number}
 */
let ncbiLastErrorHttpCode = 0;

/**
 * 直近の NCBI 呼び出しの HTTP エラーコードを返す（成功・通信例外・未呼び出しは 0）
 * @return {number}
 */
function getLastNcbiErrorHttpCode() {
  return ncbiLastErrorHttpCode;
}

/**
 * NCBI のリクエストパラメータに、キーがあるときだけ api_key を付ける（params を直接変更して返す）
 *
 * キーが空・null のまま付けると "api_key=null" などの不正なキーとして NCBI がエラーを返すため、
 * 空なら付けない（NCBI はキー無しでも IP ごとに毎秒 3 件まで受け付ける）。
 * buildNcbiFormBody() で空の値を一律に省かないのは、term などほかのパラメータまで消えるため。
 * @param {Object<string, string|number>} params
 * @param {string|null|undefined} ncbiApiKey
 * @return {Object<string, string|number>}
 */
function applyNcbiApiKeyParam(params, ncbiApiKey) {
  const key =
    ncbiApiKey === null || ncbiApiKey === undefined
      ? ""
      : String(ncbiApiKey).trim();
  if (key !== "") params.api_key = key;
  return params;
}

/**
 * パラメータオブジェクトを application/x-www-form-urlencoded 文字列へ変換する
 * @param {Object<string, string|number>} params
 * @return {string}
 */
function buildNcbiFormBody(params) {
  return Object.keys(params)
    .map(function (k) {
      return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
    })
    .join("&");
}

/**
 * NCBI E-utilities エンドポイントへリクエストを送信する
 *
 * URL が長い場合（複雑な検索式や大量の PMID）は HTTP 414 エラーを防ぐため
 * 自動的に POST（application/x-www-form-urlencoded）へ切り替える。
 *
 * @param {string} baseUrl - エンドポイント URL
 * @param {Object<string, string|number>} params - リクエストパラメータ
 * @param {string} label - ログ用ラベル
 * @return {HTTPResponse}
 */
function fetchNcbiEndpoint(baseUrl, params, label) {
  ncbiLastErrorHttpCode = 0;
  const encoded = buildNcbiFormBody(params);
  const fullGetUrl = baseUrl + "?" + encoded;
  let response;
  if (fullGetUrl.length > NCBI_CONFIG.GET_MAX_URL_LENGTH) {
    Logger.log(
      `${label}: URL長(${fullGetUrl.length})が上限を超えるため POST で送信します`,
    );
    response = fetchWithRetry(
      baseUrl,
      {
        method: "post",
        contentType: "application/x-www-form-urlencoded",
        payload: encoded,
        muteHttpExceptions: true,
      },
      label,
    );
  } else {
    response = fetchWithRetry(
      fullGetUrl,
      { method: "get", muteHttpExceptions: true },
      label,
    );
  }
  const code =
    response && typeof response.getResponseCode === "function"
      ? response.getResponseCode()
      : 0;
  if (code !== 200) ncbiLastErrorHttpCode = code;
  return response;
}

/**
 * eSearch で PMID・総ヒット数・QueryTranslation・警告一覧を取得する
 *
 * @param {string} searchFormula - PubMed検索式
 * @param {string} ncbiApiKey - NCBI APIキー（任意。空ならキー無しで送る）
 * @param {object} [options] - 任意オプション
 * @param {number} [options.retmax=PUBMED_MAX_RESULTS] - 取得する最大 PMID 数（0 を指定すると件数・解釈のみ取得）
 * @param {string} [options.sort="relevance"] - 並び順（"relevance" | "pub_date"）
 * @return {{
 *   pmids: string,
 *   totalCount: number,
 *   queryTranslation: string,
 *   phrasesNotFound: string[],
 *   fieldsNotFound: string[],
 *   quotedPhrasesNotFound: string[],
 *   phrasesIgnored: string[],
 *   warnings: string[]
 * }|null}
 *   pmids はカンマ区切りの PMID（0 件または retmax=0 なら ""）、totalCount は総ヒット数。エラー時は null
 */
function getPMIDsFromPubMed(searchFormula, ncbiApiKey, options) {
  const opts = options && typeof options === "object" ? options : {};
  const hasExplicitRetmax =
    opts.retmax !== undefined && opts.retmax !== null && opts.retmax !== "";
  const parsedRetmax = hasExplicitRetmax ? parseInt(opts.retmax, 10) : NaN;
  const retmax =
    !isNaN(parsedRetmax) && parsedRetmax >= 0
      ? Math.min(PUBMED_MAX_RESULTS, parsedRetmax)
      : PUBMED_MAX_RESULTS;
  const sortDef = resolveSearchSort(opts.sort);

  const esearchUrl =
    "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi";
  const params = applyNcbiApiKeyParam(
    {
      db: "pubmed",
      retmax: retmax,
      term: searchFormula,
    },
    ncbiApiKey,
  );
  // retmax=0（件数・QueryTranslation・警告の確認のみ）のときは sort を送らない。
  // sort=relevance を付けると PMID を返さないにもかかわらず NCBI 側で全ヒット集合の
  // Best Match スコア計算が走り、極端な遅延やタイムアウトの原因になるため。
  if (retmax > 0) {
    params.sort = sortDef.ncbiSort;
  }
  Logger.log(
    `getPMIDsFromPubMed: retmax=${retmax}, sort=${params.sort || "(省略)"}, term=${String(searchFormula || "").substring(0, 100)}...`,
  );

  try {
    Logger.log("NCBI eSearch API 呼び出し開始");
    const startMs = Date.now();
    const response = fetchNcbiEndpoint(esearchUrl, params, "eSearch");
    const responseCode = response.getResponseCode();
    const responseText = response.getContentText();
    Logger.log(
      `NCBI eSearch API 応答: HTTP ${responseCode} (${Date.now() - startMs}ms, retmax=${retmax}, sort=${params.sort || "(省略)"})`,
    );

    if (responseCode !== 200) {
      Logger.log("PubMed eSearchエラー: HTTP " + responseCode);
      logWithMaskedApiKeys("レスポンス: " + responseText);
      return null;
    }
    const result = parsePMIDsFromXML(responseText);
    if (result === null) {
      Logger.log("PMIDのXMLパースに失敗しました。");
      return null;
    }
    // PMID を求めたのに、ヒットがあって PMID が 1 件も無い応答は壊れている（件数だけの確認は retmax=0 で呼ぶ）
    if (retmax > 0 && result.totalCount > 0 && result.pmids === "") {
      Logger.log(
        `eSearch の応答に PMID がありません（総件数=${result.totalCount}。エラー扱い）。`,
      );
      return null;
    }
    Logger.log(
      "eSearch成功, 総件数=" +
        result.totalCount +
        ", 取得PMIDs => " +
        (result.pmids ? result.pmids.substring(0, 100) + "..." : "0件"),
    );
    return result;
  } catch (err) {
    logWithMaskedApiKeys("eSearch例外: " + err);
    logWithMaskedApiKeys("Stack: " + err.stack);
    return null;
  }
}

/**
 * 親要素から指定タグ名の子要素のテキスト配列（重複除去・空除外）を取り出す
 * @param {Element|null} parent
 * @param {string} tagName
 * @return {string[]}
 */
function extractChildTextList(parent, tagName) {
  if (!parent) return [];
  const elems = parent.getChildren(tagName);
  if (!elems || elems.length === 0) return [];
  const seen = new Set();
  const list = [];
  elems.forEach(function (el) {
    const val = normalizeXmlSingleLine(el.getValue());
    if (val && !seen.has(val)) {
      seen.add(val);
      list.push(val);
    }
  });
  return list;
}

/**
 * eSearch のレスポンス XML から PMID・総件数・QueryTranslation・ErrorList・WarningList を取り出す
 * IdList の有無（retmax=0 や 0 件時）にかかわらず、常に解釈情報と警告・エラー詳細を抽出する。
 *
 * @param {string} xmlStr - eSearchのレスポンスXML文字列
 * @return {{
 *   pmids: string,
 *   totalCount: number,
 *   queryTranslation: string,
 *   phrasesNotFound: string[],
 *   fieldsNotFound: string[],
 *   quotedPhrasesNotFound: string[],
 *   phrasesIgnored: string[],
 *   warnings: string[]
 * }|null}
 *   0 件（<Count>0</Count>）は totalCount: 0, pmids: "" を含むオブジェクト。
 *   空応答・eSearchResult 以外の応答・<Count> の無い応答・<ERROR> 応答・XML 解析失敗は null（0 件と混同しない）
 */
function parsePMIDsFromXML(xmlStr) {
  try {
    if (!xmlStr || typeof xmlStr !== "string" || xmlStr.trim() === "") {
      Logger.log("parsePMIDsFromXML: 入力XMLが空です（エラー扱い）。");
      return null;
    }
    const doc = XmlService.parse(xmlStr);
    const root = doc.getRootElement();
    // 障害時に HTTP 200 のままメンテナンス画面などが返ることがある
    if (!root || root.getName() !== "eSearchResult") {
      Logger.log(
        "parsePMIDsFromXML: 予期しないルート要素です: " +
          (root ? root.getName() : "(null)"),
      );
      return null;
    }

    // NCBI は HTTP 200 のまま <ERROR> を返すことがあるため、0 件と混同せず null で失敗を伝える
    const errorElem = root.getChild("ERROR");
    if (errorElem) {
      logWithMaskedApiKeys("eSearch XML エラー応答: " + errorElem.getText());
      return null;
    }

    // <Count> は検索式に一致した総件数（retmax=0 や 0 件でも必ず返される）。無ければ応答が壊れている
    const countElem = root.getChild("Count");
    const countText = countElem ? countElem.getText().trim() : "";
    if (!/^\d+$/.test(countText)) {
      Logger.log("parsePMIDsFromXML: <Count> が無いか、数字ではありません（エラー扱い）。");
      return null;
    }
    const totalCount = parseInt(countText, 10);

    // QueryTranslation
    const qtElem = root.getChild("QueryTranslation");
    const queryTranslation = qtElem ? normalizeXmlSingleLine(qtElem.getValue()) : "";

    // ErrorList（PhraseNotFound / FieldNotFound）
    const errorList = root.getChild("ErrorList");
    const phrasesNotFound = extractChildTextList(errorList, "PhraseNotFound");
    const fieldsNotFound = extractChildTextList(errorList, "FieldNotFound");
    if (phrasesNotFound.length > 0) {
      Logger.log("eSearch ErrorList PhraseNotFound: " + phrasesNotFound.join(", "));
    }
    if (fieldsNotFound.length > 0) {
      Logger.log("eSearch ErrorList FieldNotFound: " + fieldsNotFound.join(", "));
    }

    // WarningList（PhraseIgnored / QuotedPhraseNotFound / OutputMessage）
    // OutputMessage（0 件時の "No items found." 等）と問題警告を自動修正判定で区別できるよう、
    // quotedPhrasesNotFound / phrasesIgnored は構造化配列としても返す（warnings は画面の警告表示用で、件数は数えない）
    const warningList = root.getChild("WarningList");
    const outputMessages = extractChildTextList(warningList, "OutputMessage");
    const phrasesIgnored = extractChildTextList(warningList, "PhraseIgnored");
    const quotedPhrasesNotFound = extractChildTextList(
      warningList,
      "QuotedPhraseNotFound",
    );
    const warnings = [];
    const seenWarn = new Set();
    const pushWarn = function (msg) {
      if (msg && !seenWarn.has(msg)) {
        seenWarn.add(msg);
        warnings.push(msg);
      }
    };
    outputMessages.forEach(pushWarn);
    phrasesIgnored.forEach(function (w) {
      pushWarn("無視された語句: " + w);
    });
    quotedPhrasesNotFound.forEach(function (w) {
      pushWarn("引用句が見つかりません: " + w);
    });

    // IdList（retmax=0 や 0 件時は空または未出力）
    const idListElement = root.getChild("IdList");
    const idElements = idListElement ? idListElement.getChildren("Id") : [];
    const pmidArray = (idElements || [])
      .map(function (el) {
        return el.getText().trim();
      })
      .filter(Boolean);
    const pmids = pmidArray.join(",");

    return {
      pmids: pmids,
      totalCount: totalCount,
      queryTranslation: queryTranslation,
      phrasesNotFound: phrasesNotFound,
      fieldsNotFound: fieldsNotFound,
      quotedPhrasesNotFound: quotedPhrasesNotFound,
      phrasesIgnored: phrasesIgnored,
      warnings: warnings,
    };
  } catch (err) {
    logWithMaskedApiKeys("parsePMIDsFromXMLエラー: " + err);
    logWithMaskedApiKeys("Input XML (start): " + xmlStr.substring(0, 200));
    logWithMaskedApiKeys("Stack: " + err.stack);
    // 解析失敗を 0 件と区別するため null を返す（呼び出し元がエラーとして扱う）
    return null;
  }
}

/**
 * XML の文字列から余分な改行・連続空白を除去して 1 行に整える
 * @param {string} text
 * @return {string}
 */
function normalizeXmlSingleLine(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

/**
 * <Abstract> 要素から構造化ラベル付きのアブストラクト文字列を取り出す
 * タイトル・アブストラクトは <i> <sup> <sub> などの子要素を含むことがあるため getValue() を使う。
 * @param {Element|null} abstractElem
 * @return {string}
 */
function extractAbstractText(abstractElem) {
  if (!abstractElem) return PLACEHOLDER_VALUES.ABSTRACT;
  const abstractTexts = abstractElem.getChildren("AbstractText");
  if (abstractTexts && abstractTexts.length > 0) {
    const parts = abstractTexts
      .map(function (at) {
        const label = at.getAttribute("Label");
        const text = normalizeXmlSingleLine(at.getValue());
        if (!text) return "";
        return label && label.getValue()
          ? `[${label.getValue()}] ${text}`
          : text;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : PLACEHOLDER_VALUES.ABSTRACT_TEXT;
  }
  return (
    normalizeXmlSingleLine(abstractElem.getValue()) ||
    PLACEHOLDER_VALUES.ABSTRACT_TEXT
  );
}

/**
 * <AuthorList> 要素から構造化著者オブジェクトの配列を取り出す
 * 個人著者と団体著者（CollectiveName）を明確に区別し、引用エクスポート（RIS / BibTeX / Vancouver）で
 * 姓名分割が壊れないようにする。
 * @param {Element|null} authorListElem
 * @return {Array<{isCollective: boolean, lastName?: string, foreName?: string, initials?: string, collectiveName?: string}>}
 */
function extractStructuredAuthorsFromList(authorListElem) {
  if (!authorListElem) return [];
  const authorElems = authorListElem.getChildren("Author");
  if (!authorElems || authorElems.length === 0) return [];

  const structured = [];
  authorElems.forEach(function (a) {
    const lastNameElem = a.getChild("LastName");
    const foreNameElem = a.getChild("ForeName");
    const initialsElem = a.getChild("Initials");
    const collectiveElem = a.getChild("CollectiveName");

    const lastName = lastNameElem
      ? normalizeXmlSingleLine(lastNameElem.getText())
      : "";
    const foreName = foreNameElem
      ? normalizeXmlSingleLine(foreNameElem.getText())
      : "";
    const initials = initialsElem
      ? normalizeXmlSingleLine(initialsElem.getText())
      : "";
    const collectiveName = collectiveElem
      ? normalizeXmlSingleLine(collectiveElem.getValue())
      : "";

    if (collectiveName) {
      structured.push({
        isCollective: true,
        collectiveName: collectiveName,
      });
    } else if (lastName) {
      structured.push({
        isCollective: false,
        lastName: lastName,
        foreName: foreName,
        initials: initials,
      });
    }
  });

  return structured;
}

/**
 * 構造化著者配列から表示用・シート保存用の著者名一覧文字列を組み立てる
 * @param {Array<object>} structuredAuthors
 * @return {string}
 */
function formatStructuredAuthorsSummary(structuredAuthors) {
  if (!Array.isArray(structuredAuthors) || structuredAuthors.length === 0) {
    return PLACEHOLDER_VALUES.AUTHORS;
  }
  const names = structuredAuthors
    .map(function (a) {
      if (!a) return "";
      if (a.isCollective) return a.collectiveName || "";
      return `${a.lastName || ""} ${a.foreName || a.initials || ""}`.trim();
    })
    .filter(Boolean);
  return names.length > 0 ? names.join(", ") : PLACEHOLDER_VALUES.AUTHORS;
}

/**
 * <AuthorList> 要素から著者名一覧文字列を取り出す（CollectiveName にも対応）
 * @param {Element|null} authorListElem
 * @return {string}
 */
function extractAuthorsFromList(authorListElem) {
  return formatStructuredAuthorsSummary(
    extractStructuredAuthorsFromList(authorListElem),
  );
}

/**
 * <PublicationTypeList> 要素から重複除去済みの PublicationType 配列を取り出す
 * @param {Element|null} pubTypeListElem
 * @return {Array<string>}
 */
function extractPublicationTypes(pubTypeListElem) {
  if (!pubTypeListElem) return [];
  const elems = pubTypeListElem.getChildren("PublicationType");
  if (!elems || elems.length === 0) return [];
  const seen = new Set();
  const types = [];
  elems.forEach(function (el) {
    const val = normalizeXmlSingleLine(el.getValue());
    if (!val) return;
    const key = val.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      types.push(val);
    }
  });
  return types;
}

/**
 * PublicationTypes と <CommentsCorrectionsList> から撤回ステータスと訂正有無を判定する
 * 重複該当時は retracted > concern > retraction_notice の優先順位で代表値を決定する。
 *
 * @param {Array<string>} publicationTypes
 * @param {Element|null} commentsListElem - <CommentsCorrectionsList> 要素
 * @return {{retractionStatus: string, hasErratum: boolean}}
 */
function extractRetractionInfo(publicationTypes, commentsListElem) {
  const lowerTypes = (publicationTypes || []).map(function (t) {
    return String(t || "").trim().toLowerCase();
  });

  let isRetracted = lowerTypes.indexOf("retracted publication") !== -1;
  let hasConcern = false;
  let isRetractionNotice =
    lowerTypes.indexOf("retraction of publication") !== -1;
  let hasErratum = false;

  if (commentsListElem) {
    const comments = commentsListElem.getChildren("CommentsCorrections");
    if (comments && comments.length > 0) {
      comments.forEach(function (cc) {
        const refTypeAttr = cc.getAttribute("RefType");
        if (!refTypeAttr) return;
        const refType = String(refTypeAttr.getValue() || "")
          .trim()
          .toLowerCase();
        if (refType === "retractionin") isRetracted = true;
        else if (refType === "expressionofconcernin") hasConcern = true;
        else if (refType === "retractionof") isRetractionNotice = true;
        else if (refType === "erratumin") hasErratum = true;
      });
    }
  }

  let retractionStatus = "";
  if (isRetracted) {
    retractionStatus = "retracted";
  } else if (hasConcern) {
    retractionStatus = "concern";
  } else if (isRetractionNotice) {
    retractionStatus = "retraction_notice";
  }

  return {
    retractionStatus: retractionStatus,
    hasErratum: hasErratum,
  };
}

/**
 * <Article>/<Pagination> 要素からページ番号文字列を取り出す
 * @param {Element|null} paginationElem
 * @return {string}
 */
function extractArticlePagination(paginationElem) {
  if (!paginationElem) return "";
  const medlinePgn = paginationElem.getChild("MedlinePgn");
  if (medlinePgn) {
    const pgn = normalizeXmlSingleLine(medlinePgn.getText());
    if (pgn) return pgn;
  }
  const startPage = paginationElem.getChild("StartPage");
  const endPage = paginationElem.getChild("EndPage");
  const startText = startPage ? normalizeXmlSingleLine(startPage.getText()) : "";
  const endText = endPage ? normalizeXmlSingleLine(endPage.getText()) : "";
  if (startText && endText && startText !== endText) {
    return `${startText}-${endText}`;
  }
  return startText || endText || "";
}

/**
 * <Journal> 要素から ISSN を取り出す
 * @param {Element|null} journalNode
 * @return {string}
 */
function extractJournalIssn(journalNode) {
  if (!journalNode) return "";
  const issnElem = journalNode.getChild("ISSN");
  return issnElem ? normalizeXmlSingleLine(issnElem.getText()) : "";
}

/**
 * <PubDate> 要素から 4 桁の発行年を取り出す
 * @param {Element|null} pubDateNode
 * @return {string} 年（見つからなければ ""）
 */
function extractYearFromPubDate(pubDateNode) {
  if (!pubDateNode) return "";
  const yearElem = pubDateNode.getChild("Year");
  if (yearElem && yearElem.getText().trim()) {
    return yearElem.getText().trim();
  }
  const medlineDateElem = pubDateNode.getChild("MedlineDate");
  if (medlineDateElem) {
    const match = medlineDateElem.getText().match(/\b(\d{4})\b/);
    if (match) return match[1];
  }
  return "";
}

/**
 * PubmedData / PubmedBookData 内の ArticleIdList から指定 IdType の値を探す
 * @param {Element|null} dataNode - PubmedData または PubmedBookData
 * @param {string} targetType - "doi" / "pmc" など（小文字比較）
 * @return {string} 見つかった ID（無ければ ""）
 */
function findArticleId(dataNode, targetType) {
  if (!dataNode) return "";
  const articleIdList = dataNode.getChild("ArticleIdList");
  if (!articleIdList) return "";
  const articleIds = articleIdList.getChildren("ArticleId");
  if (!articleIds) return "";
  const lowerTarget = targetType.toLowerCase();
  for (let i = 0; i < articleIds.length; i++) {
    const idTypeAttr = articleIds[i].getAttribute("IdType");
    if (idTypeAttr && idTypeAttr.getValue().toLowerCase() === lowerTarget) {
      return articleIds[i].getText().trim();
    }
  }
  return "";
}

/**
 * <PubmedArticle> 要素 1 件を論文オブジェクトへ変換する
 * 拡張列向けの PM_PubTypes / PM_RetractionStatus に加え、引用エクスポート用の構造化書誌
 * （Volume / Issue / Pages / ISSN / JournalAbbrev / StructuredAuthors）も抽出する。
 * @param {Element} pubmedArticle
 * @return {object}
 */
function parsePubmedArticleElement(pubmedArticle) {
  let pmid = "";
  let title = PLACEHOLDER_VALUES.TITLE;
  let abstractText = PLACEHOLDER_VALUES.ABSTRACT;
  let structuredAuthors = [];
  let authors = PLACEHOLDER_VALUES.AUTHORS;
  let journal = PLACEHOLDER_VALUES.JOURNAL;
  let journalAbbrev = "";
  let publicationYear = PLACEHOLDER_VALUES.YEAR;
  let volume = "";
  let issue = "";
  let pages = "";
  let issn = "";
  let doi = "";
  let publicationTypes = [];
  let retractionStatus = "";
  let hasErratum = false;

  const pubmedData = pubmedArticle.getChild("PubmedData");
  const citation = pubmedArticle.getChild("MedlineCitation");
  if (citation) {
    const pmidElem = citation.getChild("PMID");
    if (pmidElem) pmid = pmidElem.getText().trim();

    const medlineJournalInfo = citation.getChild("MedlineJournalInfo");
    if (medlineJournalInfo) {
      const medlineTa = medlineJournalInfo.getChild("MedlineTA");
      if (medlineTa && medlineTa.getText().trim()) {
        journalAbbrev = normalizeXmlSingleLine(medlineTa.getText());
      }
      if (!issn) {
        const issnLinking = medlineJournalInfo.getChild("ISSNLinking");
        if (issnLinking && issnLinking.getText().trim()) {
          issn = normalizeXmlSingleLine(issnLinking.getText());
        }
      }
    }

    const article = citation.getChild("Article");
    if (article) {
      const titleElem = article.getChild("ArticleTitle");
      if (titleElem) {
        title =
          normalizeXmlSingleLine(titleElem.getValue()) ||
          PLACEHOLDER_VALUES.TITLE;
      } else {
        const vernacularElem = article.getChild("VernacularTitle");
        if (vernacularElem) {
          title =
            normalizeXmlSingleLine(vernacularElem.getValue()) ||
            PLACEHOLDER_VALUES.TITLE;
        }
      }

      abstractText = extractAbstractText(article.getChild("Abstract"));

      // DOI 抽出（ELocationID を優先。ValidYN 未指定でも "N" でなければ有効とみなす）
      const eLocationIDs = article.getChildren("ELocationID");
      if (eLocationIDs) {
        for (let i = 0; i < eLocationIDs.length; i++) {
          const elem = eLocationIDs[i];
          const idType = elem.getAttribute("EIdType");
          const valid = elem.getAttribute("ValidYN");
          if (
            idType &&
            idType.getValue().toLowerCase() === "doi" &&
            (!valid || valid.getValue() !== "N")
          ) {
            doi = elem.getText().trim();
            break;
          }
        }
      }
      if (!doi) {
        doi = findArticleId(pubmedData, "doi");
      }

      structuredAuthors = extractStructuredAuthorsFromList(
        article.getChild("AuthorList"),
      );
      authors = formatStructuredAuthorsSummary(structuredAuthors);

      // ジャーナル・巻号・ISSN・出版年
      const journalNode = article.getChild("Journal");
      if (journalNode) {
        const jt = journalNode.getChild("Title");
        const isoAbbr = journalNode.getChild("ISOAbbreviation");
        if (jt && jt.getText().trim()) {
          journal = normalizeXmlSingleLine(jt.getText());
        } else if (isoAbbr && isoAbbr.getText().trim()) {
          journal = normalizeXmlSingleLine(isoAbbr.getText());
        }
        if (!journalAbbrev && isoAbbr && isoAbbr.getText().trim()) {
          journalAbbrev = normalizeXmlSingleLine(isoAbbr.getText());
        }

        const journalIssn = extractJournalIssn(journalNode);
        if (journalIssn) issn = journalIssn;

        const journalIssue = journalNode.getChild("JournalIssue");
        if (journalIssue) {
          const volElem = journalIssue.getChild("Volume");
          if (volElem && volElem.getText().trim()) {
            volume = normalizeXmlSingleLine(volElem.getText());
          }
          const issueElem = journalIssue.getChild("Issue");
          if (issueElem && issueElem.getText().trim()) {
            issue = normalizeXmlSingleLine(issueElem.getText());
          }
          const year = extractYearFromPubDate(journalIssue.getChild("PubDate"));
          if (year) publicationYear = year;
        }
      }

      pages = extractArticlePagination(article.getChild("Pagination"));

      // PubDate で年が取れなかった場合は電子出版日（ArticleDate）から補う
      if (publicationYear === PLACEHOLDER_VALUES.YEAR) {
        const articleDates = article.getChildren("ArticleDate");
        if (articleDates && articleDates.length > 0) {
          const fallbackYear = extractYearFromPubDate(articleDates[0]);
          if (fallbackYear) publicationYear = fallbackYear;
        }
      }

      publicationTypes = extractPublicationTypes(
        article.getChild("PublicationTypeList"),
      );
    }

    const retractionInfo = extractRetractionInfo(
      publicationTypes,
      citation.getChild("CommentsCorrectionsList"),
    );
    retractionStatus = retractionInfo.retractionStatus;
    hasErratum = retractionInfo.hasErratum;
  }

  const pmcid = findArticleId(pubmedData, "pmc");

  return {
    PMID: pmid,
    Title: title || PLACEHOLDER_VALUES.TITLE,
    Abstract: abstractText || PLACEHOLDER_VALUES.ABSTRACT,
    Authors: authors || PLACEHOLDER_VALUES.AUTHORS,
    Journal: journal || PLACEHOLDER_VALUES.JOURNAL,
    JournalAbbrev: journalAbbrev || "",
    "Publication Year": publicationYear || PLACEHOLDER_VALUES.YEAR,
    Volume: volume || "",
    Issue: issue || "",
    Pages: pages || "",
    ISSN: issn || "",
    DOI: doi || "",
    PMCID: pmcid || "",
    StructuredAuthors: structuredAuthors,
    PublicationTypes: publicationTypes,
    PM_PubTypes: publicationTypes.join("; "),
    PM_RetractionStatus: retractionStatus,
    HasErratum: hasErratum,
  };
}

/**
 * <PubmedBookArticle> 要素 1 件（NCBI Bookshelf 文献）を論文オブジェクトへ変換する
 * @param {Element} bookArticle
 * @return {object}
 */
function parsePubmedBookArticleElement(bookArticle) {
  let pmid = "";
  let title = PLACEHOLDER_VALUES.TITLE;
  let abstractText = PLACEHOLDER_VALUES.ABSTRACT;
  let structuredAuthors = [];
  let authors = PLACEHOLDER_VALUES.AUTHORS;
  let journal = PLACEHOLDER_VALUES.JOURNAL;
  let publicationYear = PLACEHOLDER_VALUES.YEAR;
  let publicationTypes = [];

  const bookData = bookArticle.getChild("PubmedBookData");
  const bookDoc = bookArticle.getChild("BookDocument");
  if (bookDoc) {
    const pmidElem = bookDoc.getChild("PMID");
    if (pmidElem) pmid = pmidElem.getText().trim();

    const articleTitle = bookDoc.getChild("ArticleTitle");
    const book = bookDoc.getChild("Book");
    const bookTitle = book ? book.getChild("BookTitle") : null;
    if (articleTitle) {
      title =
        normalizeXmlSingleLine(articleTitle.getValue()) ||
        PLACEHOLDER_VALUES.TITLE;
    } else if (bookTitle) {
      title =
        normalizeXmlSingleLine(bookTitle.getValue()) ||
        PLACEHOLDER_VALUES.TITLE;
    }
    if (bookTitle) {
      journal =
        normalizeXmlSingleLine(bookTitle.getValue()) ||
        PLACEHOLDER_VALUES.JOURNAL;
    }

    abstractText = extractAbstractText(bookDoc.getChild("Abstract"));

    const authorLists = bookDoc.getChildren("AuthorList");
    if (authorLists && authorLists.length > 0) {
      structuredAuthors = extractStructuredAuthorsFromList(authorLists[0]);
      authors = formatStructuredAuthorsSummary(structuredAuthors);
    } else if (book) {
      const bookAuthors = book.getChildren("AuthorList");
      if (bookAuthors && bookAuthors.length > 0) {
        structuredAuthors = extractStructuredAuthorsFromList(bookAuthors[0]);
        authors = formatStructuredAuthorsSummary(structuredAuthors);
      }
    }

    if (book) {
      const year = extractYearFromPubDate(book.getChild("PubDate"));
      if (year) publicationYear = year;
    }
    if (publicationYear === PLACEHOLDER_VALUES.YEAR) {
      const contribYear = extractYearFromPubDate(bookDoc.getChild("ContributionDate"));
      if (contribYear) publicationYear = contribYear;
    }

    publicationTypes = extractPublicationTypes(
      bookDoc.getChild("PublicationTypeList"),
    );
  }

  return {
    PMID: pmid,
    Title: title || PLACEHOLDER_VALUES.TITLE,
    Abstract: abstractText || PLACEHOLDER_VALUES.ABSTRACT,
    Authors: authors || PLACEHOLDER_VALUES.AUTHORS,
    Journal: journal || PLACEHOLDER_VALUES.JOURNAL,
    JournalAbbrev: "",
    "Publication Year": publicationYear || PLACEHOLDER_VALUES.YEAR,
    Volume: "",
    Issue: "",
    Pages: "",
    ISSN: "",
    DOI: findArticleId(bookData, "doi"),
    PMCID: findArticleId(bookData, "pmc"),
    StructuredAuthors: structuredAuthors,
    PublicationTypes: publicationTypes,
    PM_PubTypes: publicationTypes.join("; "),
    PM_RetractionStatus: "",
    HasErratum: false,
  };
}

/**
 * PubMedのefetchレスポンスXMLから論文情報を抽出する関数
 * <PubmedArticle> と <PubmedBookArticle> の両方に対応する。
 * 1件ごとのパースエラーはその論文だけを飛ばして続行する。
 * @param {string} xmlStr - eFetchのレスポンスXML文字列
 * @return {Array|null} 論文情報オブジェクトの配列。該当する論文が無い <PubmedArticleSet> は []。
 *   空応答・想定外の応答（<eFetchResult><ERROR> など）・XML全体の解析失敗は null（0 件と混同しない）
 */
function parsePaperInfoFromXML(xmlStr) {
  const results = [];
  try {
    if (!xmlStr || typeof xmlStr !== "string" || xmlStr.trim() === "") {
      Logger.log("parsePaperInfoFromXML: 入力XMLが空です（エラー扱い）。");
      return null;
    }
    const doc = XmlService.parse(xmlStr);
    const root = doc.getRootElement();
    if (!root) {
      Logger.log("parsePaperInfoFromXML: XMLルート要素が見つかりません。");
      return null;
    }
    const errorElem = root.getChild("ERROR");
    if (errorElem) {
      logWithMaskedApiKeys("eFetch XML エラー応答: " + errorElem.getText());
      return null;
    }

    // PubmedArticleSet（通常・Book 混在あり）、または単体の PubmedArticle / PubmedBookArticle に対応
    let articleEntries = [];
    const rootName = root.getName();
    if (rootName === "PubmedArticleSet") {
      const children = root.getChildren();
      articleEntries = children.filter(function (el) {
        const name = el.getName();
        return name === "PubmedArticle" || name === "PubmedBookArticle";
      });
    } else if (rootName === "PubmedArticle" || rootName === "PubmedBookArticle") {
      articleEntries = [root];
    } else {
      logWithMaskedApiKeys(
        "parsePaperInfoFromXML: 予期せぬルート要素です: " +
          rootName +
          " / " +
          xmlStr.substring(0, 200),
      );
      return null;
    }

    if (articleEntries.length === 0) {
      Logger.log(
        "parsePaperInfoFromXML: <PubmedArticle>/<PubmedBookArticle>要素が見つかりません。",
      );
      return [];
    }
    Logger.log(
      `parsePaperInfoFromXML: ${articleEntries.length}件の記事を処理します。`,
    );

    articleEntries.forEach(function (entry, index) {
      try {
        const paper =
          entry.getName() === "PubmedBookArticle"
            ? parsePubmedBookArticleElement(entry)
            : parsePubmedArticleElement(entry);
        results.push(paper);
      } catch (parseArticleError) {
        Logger.log(
          `論文記事 ${index + 1} のパース中にエラー: ${parseArticleError}`,
        );
      }
    });

    Logger.log(
      `parsePaperInfoFromXML: ${results.length}件の論文情報を正常にパースしました。`,
    );
    return results;
  } catch (err) {
    logWithMaskedApiKeys("parsePaperInfoFromXML 全体エラー: " + err);
    logWithMaskedApiKeys("Input XML (start): " + xmlStr.substring(0, 500));
    logWithMaskedApiKeys("Stack: " + err.stack);
    // 解析失敗を 0 件と区別するため null を返す（呼び出し元がエラーとして扱う）
    return null;
  }
}

/**
 * eFetch + chunk(100件) (エラー時にnullを返す修正版)
 * @param {string} pmidList - カンマ区切りのPMIDリスト
 * @param {string} ncbiApiKey - NCBI APIキー（任意。空ならキー無しで送る）
 * @return {Array|null} 論文情報の配列、またはエラー時にnull
 */
function getPaperInfoFromPubMed(pmidList, ncbiApiKey) {
  ncbiLastErrorHttpCode = 0;
  if (!pmidList || typeof pmidList !== "string") {
    Logger.log("getPaperInfoFromPubMed: 不正なpmidListです。");
    return null;
  }
  const pmids = pmidList
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (pmids.length === 0) {
    Logger.log("getPaperInfoFromPubMed: PMIDリストが空です。");
    return [];
  }
  Logger.log(`getPaperInfoFromPubMed: ${pmids.length}件のPMIDで詳細取得開始`);

  let allPapers = [];
  const chunkSize = NCBI_CONFIG.EFETCH_CHUNK_SIZE;
  const delayBetweenChunks = NCBI_CONFIG.REQUEST_INTERVAL_MS;

  for (let startIndex = 0; startIndex < pmids.length; startIndex += chunkSize) {
    const endIndex = Math.min(startIndex + chunkSize, pmids.length);
    const chunkPmids = pmids.slice(startIndex, endIndex);
    Logger.log(
      `eFetchチャンク処理開始: index=${startIndex}, count=${chunkPmids.length}`,
    );

    const papersChunk = fetchPaperInfoChunk(chunkPmids, ncbiApiKey);

    if (papersChunk === null) {
      Logger.log(
        "エラー: 論文詳細情報チャンクの取得に失敗しました。処理を中断します。",
      );
      return null;
    }

    allPapers = allPapers.concat(papersChunk);

    if (endIndex < pmids.length) {
      Logger.log(`${delayBetweenChunks}ms 待機します...`);
      Utilities.sleep(delayBetweenChunks);
    }
  }

  Logger.log(`eFetchによる論文詳細取得完了。総数: ${allPapers.length}`);
  return allPapers;
}

/**
 * eFetchで指定されたPMID配列の論文情報を取得 (エラー時にnullを返す修正版)
 * @param {Array<string>} pmidArray - PMIDの配列
 * @param {string} ncbiApiKey - NCBI APIキー（任意。空ならキー無しで送る）
 * @return {Array|null} 論文情報オブジェクトの配列、またはエラー時にnull
 */
function fetchPaperInfoChunk(pmidArray, ncbiApiKey) {
  if (!pmidArray || !Array.isArray(pmidArray) || pmidArray.length === 0) {
    Logger.log("fetchPaperInfoChunk: PMID配列が空または不正です。");
    return [];
  }

  const efetchUrl = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi";
  const ids = pmidArray.join(",");
  const params = applyNcbiApiKeyParam(
    {
      db: "pubmed",
      rettype: "abstract",
      retmode: "xml",
      id: ids,
    },
    ncbiApiKey,
  );
  Logger.log(`fetchPaperInfoChunk: ${pmidArray.length}件のPMIDでefetch実行`);

  try {
    Logger.log("NCBI eFetch API 呼び出し開始 (chunk)");
    const response = fetchNcbiEndpoint(efetchUrl, params, "eFetch");
    const responseCode = response.getResponseCode();
    const responseText = response.getContentText();
    Logger.log("NCBI eFetch API 応答: HTTP " + responseCode);

    if (responseCode === 200) {
      const papers = parsePaperInfoFromXML(responseText);
      if (papers === null) {
        Logger.log("論文情報のXMLパースに失敗しました (chunk=" + ids + ")");
        return null;
      }
      Logger.log(`eFetchチャンク成功, 取得件数: ${papers.length}`);
      return papers;
    } else {
      Logger.log("eFetchエラー: HTTP " + responseCode + " (chunk=" + ids + ")");
      logWithMaskedApiKeys("レスポンス: " + responseText);
      return null;
    }
  } catch (err) {
    logWithMaskedApiKeys("fetchPaperInfoChunk例外: " + err + " (chunk=" + ids + ")");
    logWithMaskedApiKeys("Stack: " + err.stack);
    return null;
  }
}

/**
 * NCBI eLink のレスポンス XML から関連 PMID の配列を抽出する
 * - 正常な 0 件（<eLinkResult> 内に LinkSetDb 無し / Link 無し）は { pmids: [], totalCount: 0 } を返す
 * - 空応答・非 eLinkResult・XML 解析失敗・<ERROR> 応答は null を返す（エラーを 0 件と混同しない）
 * - pubmed_pubmed などでシード論文自身の PMID が含まれる場合は seedPmid で除外する
 *
 * @param {string} xmlStr - eLink のレスポンス XML 文字列
 * @param {string} [targetLinkName] - 優先抽出する LinkName（例: "pubmed_pubmed_citedin"）
 * @param {string} [seedPmid] - 結果から除外するシード PMID
 * @return {{ pmids: string[], totalCount: number }|null}
 */
function parseLinkedPmidsFromXML(xmlStr, targetLinkName, seedPmid) {
  const empty = { pmids: [], totalCount: 0 };
  try {
    if (!xmlStr || typeof xmlStr !== "string" || xmlStr.trim() === "") {
      Logger.log("parseLinkedPmidsFromXML: 入力XMLが空です（エラー扱い）。");
      return null;
    }
    const doc = XmlService.parse(xmlStr);
    const root = doc.getRootElement();
    if (!root || root.getName() !== "eLinkResult") {
      Logger.log(
        "parseLinkedPmidsFromXML: 予期しないルート要素です: " +
          (root ? root.getName() : "(null)"),
      );
      return null;
    }

    const rootError = root.getChild("ERROR");
    if (rootError) {
      logWithMaskedApiKeys("eLink XML エラー応答: " + rootError.getText());
      return null;
    }

    const linkSets = root.getChildren("LinkSet") || [];
    if (linkSets.length === 0) return empty;

    const normalizedTarget = targetLinkName
      ? String(targetLinkName).trim().toLowerCase()
      : "";
    const normalizedSeed = seedPmid ? String(seedPmid).trim() : "";

    const matchedDbs = [];
    const fallbackDbs = [];

    for (let i = 0; i < linkSets.length; i++) {
      const ls = linkSets[i];
      const lsError = ls.getChild("ERROR");
      if (lsError) {
        logWithMaskedApiKeys("eLink LinkSet エラー応答: " + lsError.getText());
        return null;
      }
      const dbs = ls.getChildren("LinkSetDb") || [];
      for (let j = 0; j < dbs.length; j++) {
        const db = dbs[j];
        const linkNameElem = db.getChild("LinkName");
        const ln = linkNameElem
          ? String(linkNameElem.getText() || "").trim().toLowerCase()
          : "";
        if (normalizedTarget && ln === normalizedTarget) {
          matchedDbs.push(db);
        } else {
          fallbackDbs.push(db);
        }
      }
    }

    // targetLinkName が指定されている場合は一致した LinkSetDb のみ対象にする
    // （無関係なリンク種別が混ざるのを防ぐ。未指定時は全 LinkSetDb を対象）
    const targetDbs = normalizedTarget ? matchedDbs : fallbackDbs;
    if (targetDbs.length === 0) return empty;

    const seen = new Set();
    const pmids = [];
    targetDbs.forEach(function (db) {
      const links = db.getChildren("Link") || [];
      links.forEach(function (link) {
        const idElem = link.getChild("Id");
        const id = idElem ? String(idElem.getText() || "").trim() : "";
        if (!/^\d+$/.test(id)) return;
        if (normalizedSeed && id === normalizedSeed) return;
        if (!seen.has(id)) {
          seen.add(id);
          pmids.push(id);
        }
      });
    });

    return { pmids: pmids, totalCount: pmids.length };
  } catch (err) {
    logWithMaskedApiKeys("parseLinkedPmidsFromXML エラー: " + err);
    logWithMaskedApiKeys("Input XML (start): " + String(xmlStr || "").substring(0, 200));
    logWithMaskedApiKeys("Stack: " + err.stack);
    return null;
  }
}

/**
 * NCBI eLink API で指定 PMID に紐づく関連論文（類似・被引用・参考文献）の PMID 一覧を取得する
 * - pubmed_pubmed: 類似論文（Similar articles）
 * - pubmed_pubmed_citedin: 被引用論文（Cited by / PubMed に登録された引用情報。引用元は PMC 収録論文に限らない）
 * - pubmed_pubmed_refs: 参考文献（References / PubMed 登録済み文献リスト）
 *
 * @param {string} pmid - シード論文の PMID
 * @param {string} linkName - NCBI eLink の linkname
 * @param {string} ncbiApiKey - NCBI API キー（任意。空ならキー無しで送る）
 * @return {{ pmids: string[], totalCount: number }|null} 0 件は { pmids: [], totalCount: 0 }、エラー時は null
 */
function getLinkedPmidsFromPubMed(pmid, linkName, ncbiApiKey) {
  ncbiLastErrorHttpCode = 0;
  const cleanPmid = String(pmid || "").trim();
  const cleanLinkName = String(linkName || "").trim();
  if (!/^\d+$/.test(cleanPmid)) {
    Logger.log("getLinkedPmidsFromPubMed: 不正な PMID です: " + pmid);
    return null;
  }
  if (!cleanLinkName) {
    Logger.log("getLinkedPmidsFromPubMed: linkName が未指定です。");
    return null;
  }

  const elinkUrl = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi";
  const params = applyNcbiApiKeyParam(
    {
      dbfrom: "pubmed",
      db: "pubmed",
      id: cleanPmid,
      linkname: cleanLinkName,
      retmode: "xml",
    },
    ncbiApiKey,
  );
  Logger.log(
    `getLinkedPmidsFromPubMed: pmid=${cleanPmid}, linkname=${cleanLinkName}`,
  );

  try {
    Logger.log("NCBI eLink API 呼び出し開始");
    const response = fetchNcbiEndpoint(elinkUrl, params, "eLink");
    const responseCode = response.getResponseCode();
    const responseText = response.getContentText();
    Logger.log("NCBI eLink API 応答: HTTP " + responseCode);

    if (responseCode !== 200) {
      Logger.log("PubMed eLink エラー: HTTP " + responseCode);
      logWithMaskedApiKeys("レスポンス: " + responseText);
      return null;
    }

    const parsed = parseLinkedPmidsFromXML(
      responseText,
      cleanLinkName,
      cleanPmid,
    );
    if (parsed === null) {
      Logger.log("eLink XML のパースに失敗しました。");
      return null;
    }
    Logger.log(
      `eLink 成功 (${cleanLinkName}): 総件数=${parsed.totalCount}`,
    );
    return parsed;
  } catch (err) {
    logWithMaskedApiKeys("getLinkedPmidsFromPubMed 例外: " + err);
    logWithMaskedApiKeys("Stack: " + err.stack);
    return null;
  }
}
