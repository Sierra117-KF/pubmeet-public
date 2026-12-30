// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_db_translation.js
 * 責務: DB シートと一時保管シート（PubMed_Output）のアブストラクト翻訳
 *   （対象の判定・照合キーの準備・チャンク翻訳・1 件翻訳）。
 *   訳は拡張列 PM_AbstractJa に書き、C 列の原文は変えない
 * 依存: js_config.js, js_utils.js（PMID 抽出など）, js_db.js（拡張列・行の照合）,
 *   js_search_output.js（LAST_SEARCH_META の読み込み）
 */

/**
 * 翻訳の対象か（C 列が空・欠損プレースホルダーでなく、日本語の文字を含まず、PM_AbstractJa 列がまだ空）
 * C 列が日本語の行（日本語の抄録や、旧仕様で C 列を上書きした行）は訳しようがないので対象外にする。
 * 日本語とみなすのは、かな・カナ・漢字だけ。全角の記号・英数字・空白（「P＜0.05」「37℃」など）は英文抄録にも出てくる。
 * html_js_lib_core.html の needsAbstractTranslation と同じ基準にする。
 * @param {any} text - C列（Abstract）の値
 * @param {any} [abstractJa] - PM_AbstractJa 列の値（列が無いシートでは省略してよい）
 * @return {boolean}
 */
function needsTranslation(text, abstractJa) {
  if (isEmptyAbstract(text)) return false;
  if (
    abstractJa !== undefined &&
    abstractJa !== null &&
    String(abstractJa).trim() !== ""
  ) {
    return false;
  }
  return !/[\u3041-\u3096\u30A1-\u30FA\u3400-\u4DBF\u4E00-\u9FFF\uFF66-\uFF9F]/.test(
    text,
  );
}

/**
 * 長文テキストを LanguageApp.translate の文字数上限以内に分割する
 * 上限以内なら 1 要素の配列のまま返し、既存挙動を変えない。
 * @param {string} text - 翻訳対象テキスト
 * @param {number} [maxChars=TRANSLATION_MAX_CHARS] - 1チャンクの最大文字数
 * @return {Array<string>} 分割されたテキスト配列
 */
function splitTextForTranslation(text, maxChars) {
  const limit = maxChars || TRANSLATION_MAX_CHARS;
  if (text.length <= limit) return [text];

  const chunks = [];
  const paragraphs = text.split("\n");
  let current = "";

  const pushOversized = function (segment) {
    // 1 段落が上限を超える場合は文単位（ピリオド＋空白等）、それでも超えれば文字数で分割
    const sentences = segment.split(/(?<=[.!?])\s+/);
    let buf = "";
    sentences.forEach(function (sentence) {
      if (sentence.length > limit) {
        if (buf) {
          chunks.push(buf);
          buf = "";
        }
        for (let pos = 0; pos < sentence.length; pos += limit) {
          chunks.push(sentence.slice(pos, pos + limit));
        }
        return;
      }
      const next = buf ? buf + " " + sentence : sentence;
      if (next.length > limit) {
        if (buf) chunks.push(buf);
        buf = sentence;
      } else {
        buf = next;
      }
    });
    if (buf) chunks.push(buf);
  };

  paragraphs.forEach(function (para) {
    if (para.length > limit) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushOversized(para);
      return;
    }
    const next = current ? current + "\n" + para : para;
    if (next.length > limit) {
      if (current) chunks.push(current);
      current = para;
    } else {
      current = next;
    }
  });
  if (current) chunks.push(current);

  return chunks;
}

/**
 * LanguageApp.translate の例外が 1 日あたりの呼び出し上限（クォータ超過）かを判定する
 * 大文字小文字を無視して判定する。文字数制限など通常エラーとは区別する。
 * 短時間の呼びすぎ（"Service invoked too many times in a short time"）は日次上限ではなく、
 * 少し待てば回復するので偽を返す（通常エラーとして待機・連続失敗上限の扱いにする）。
 * @param {any} err - 例外オブジェクトまたはエラーメッセージ文字列
 * @return {boolean}
 */
function isTranslationQuotaError(err) {
  if (!err) return false;
  const raw =
    typeof err === "string"
      ? err
      : err.message
        ? String(err.message)
        : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes("in a short time")) return false;
  return (
    lower.includes("service invoked too many times") ||
    lower.includes("daily limit exceeded") ||
    lower.includes("quota exceeded")
  );
}

/**
 * テキストを英語から日本語へ翻訳する（長文時は自動で分割翻訳して結合）
 * @param {string} text
 * @return {string}
 */
function translateTextEnToJa(text) {
  const chunks = splitTextForTranslation(text, TRANSLATION_MAX_CHARS);
  if (chunks.length === 1) {
    return LanguageApp.translate(chunks[0], "en", "ja");
  }
  return chunks
    .map(function (chunk, idx) {
      if (idx > 0) Utilities.sleep(150);
      return LanguageApp.translate(chunk, "en", "ja");
    })
    .join("\n");
}

/**
 * [ヘルパー] 翻訳系 UI 関数の対象 DB シート名を検証して取り出す
 * @param {object} safeParams
 * @return {{ ok: boolean, name?: string, response?: object }}
 */
function resolveTranslationSheetName(safeParams) {
  const dbSheetName = safeParams.databaseSheet
    ? String(safeParams.databaseSheet).trim()
    : "";
  if (!dbSheetName) {
    return {
      ok: false,
      response: {
        success: false,
        message: "データベースシート名が指定されていません。",
      },
    };
  }
  if (isSystemSheetName(dbSheetName)) {
    return {
      ok: false,
      response: {
        success: false,
        message: `「${dbSheetName}」はシステム用シートのため翻訳できません。`,
      },
    };
  }
  return { ok: true, name: dbSheetName };
}

/**
 * [ヘルパー] 翻訳の照合に使う A〜G 列（No. 〜 PubMed URL）と PM_AbstractJa 列を最後のデータ行まで読む
 * シートは変更しない（PM_AbstractJa 列が無いシートでは jaValues をすべて "" にし、jaCol は 0）。
 * 拡張列は「基本列数 + 1 列目」から右へ見出し名で探すので、PubMed_Output では OUTPUT_COLUMN_COUNT を渡す
 * （DB_COLUMN_COUNT のままだと J 列の PM_PubTypes を見落とす）。
 * @param {Sheet} dbSheet
 * @param {number} [baseColCount=DB_COLUMN_COUNT] - シートの基本列数
 * @return {{rows: Array<Array<any>>, jaValues: Array<string>, jaCol: number}}
 *   rows・jaValues とも 2 行目が index 0。データが無ければ空配列
 */
function readDbRowsForTranslation(dbSheet, baseColCount) {
  const base =
    Number.isInteger(baseColCount) && baseColCount > 0
      ? baseColCount
      : DB_COLUMN_COUNT;
  const jaCol = resolveExtraColumnMap(dbSheet, base).ABSTRACT_JA || 0;
  const lastDataRow = getDbLastDataRow(dbSheet);
  if (lastDataRow < 2) return { rows: [], jaValues: [], jaCol: jaCol };
  const rowCount = lastDataRow - 1;
  const maxCols =
    typeof dbSheet.getMaxColumns === "function"
      ? dbSheet.getMaxColumns()
      : DB_COL.PUBMED_URL;
  const readCols = Math.min(DB_COL.PUBMED_URL, maxCols);
  const rows = dbSheet.getRange(2, 1, rowCount, readCols).getValues();
  const jaValues = jaCol
    ? dbSheet
        .getRange(2, jaCol, rowCount, 1)
        .getValues()
        .map(function (r) {
          const v = r[0];
          return v === null || v === undefined ? "" : String(v);
        })
    : rows.map(function () {
        return "";
      });
  return { rows: rows, jaValues: jaValues, jaCol: jaCol };
}

/**
 * [ヘルパー] DB の 1 行から翻訳対象の照合キーを作る（findMatchingDbRowIndices の targets 形式）
 * PMID がある行は PMID と No. だけを返し、Title は送らない（数千件のシートでも応答を軽くするため）。
 * PMID が無い手動登録行だけ No. と Title で照合する。
 * @param {Array<any>} row - 1 行分（A 列が index 0）
 * @param {number} idx - 2 行目を 0 とした添字（A 列が空のときの No. の補完に使う）
 * @return {{pmid?: string, no: string, title?: string}}
 */
function buildTranslationTarget(row, idx) {
  const rawNo = row[DB_COL.NO - 1];
  const noStr =
    rawNo !== "" && rawNo !== null && rawNo !== undefined
      ? String(rawNo).trim()
      : String(idx + 1);
  const pmid = extractPmidFromUrl(row[DB_COL.PUBMED_URL - 1]);
  if (pmid) return { pmid: pmid, no: noStr };
  return { no: noStr, title: String(row[DB_COL.TITLE - 1] || "").trim() };
}

/**
 * [UI呼び出し用] チャンク翻訳の準備として、未翻訳のアブストラクトを持つ行の照合キー一覧を返す
 * シートは変更しない。返した targets を translateAbstractsChunk へ TRANSLATION_CHUNK_SIZE 件ずつ渡す。
 *
 * @param {object} params
 * @param {string} params.databaseSheet - 対象のデータベースシート名
 * @return {object} { success, data?: { databaseSheet, totalRows, targetCount, chunkSize, targets }, message? }
 */
function prepareTranslationTargets(params) {
  const safeParams = params || {};
  const sheetCheck = resolveTranslationSheetName(safeParams);
  if (!sheetCheck.ok) return sheetCheck.response;
  const dbSheetName = sheetCheck.name;

  try {
    Logger.log("prepareTranslationTargets 開始: " + dbSheetName);
    const dbSheet =
      SpreadsheetApp.getActiveSpreadsheet().getSheetByName(dbSheetName);
    if (!dbSheet) {
      return {
        success: false,
        message: `指定されたデータベースシート「${dbSheetName}」が見つかりません。`,
      };
    }

    const read = readDbRowsForTranslation(dbSheet);
    const targets = [];
    let totalRows = 0;
    read.rows.forEach(function (row, idx) {
      const title = String(row[DB_COL.TITLE - 1] || "").trim();
      if (!title) return;
      totalRows++;
      if (!needsTranslation(row[DB_COL.ABSTRACT - 1], read.jaValues[idx])) {
        return;
      }
      targets.push(buildTranslationTarget(row, idx));
    });

    Logger.log(
      `prepareTranslationTargets 完了: 全${totalRows}件 / 未翻訳${targets.length}件`,
    );
    return {
      success: true,
      data: {
        databaseSheet: dbSheetName,
        totalRows: totalRows,
        targetCount: targets.length,
        chunkSize: TRANSLATION_CHUNK_SIZE,
        targets: targets,
      },
    };
  } catch (err) {
    Logger.log(
      "prepareTranslationTargetsでエラー: " + err + "\nStack: " + err.stack,
    );
    return {
      success: false,
      message: "翻訳対象の確認中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [ヘルパー] チャンク翻訳の照合キーを検証して取り出す（DB 用・検索結果用で共通）
 * オブジェクト以外の要素は除き、0 件と TRANSLATION_CHUNK_MAX_TARGETS 件超は拒否する。
 * @param {any} rawTargets - params.targets
 * @return {{ ok: boolean, targets?: Array<object>, response?: object }}
 */
function normalizeTranslationChunkTargets(rawTargets) {
  const targets = Array.isArray(rawTargets)
    ? rawTargets.filter(function (t) {
        return t && typeof t === "object";
      })
    : [];
  if (targets.length === 0) {
    return {
      ok: false,
      response: { success: false, message: "翻訳対象が指定されていません。" },
    };
  }
  if (targets.length > TRANSLATION_CHUNK_MAX_TARGETS) {
    return {
      ok: false,
      response: {
        success: false,
        message: `1 回に翻訳できるのは ${TRANSLATION_CHUNK_MAX_TARGETS} 件までです。`,
      },
    };
  }
  return { ok: true, targets: targets };
}

/**
 * [ヘルパー] 1 バッチ分のアブストラクトを翻訳し、訳を指定シートの PM_AbstractJa 列へ保存する
 * （DB 用 translateAbstractsChunk と検索結果用 translateSearchOutputAbstractsChunk の共通の中核。C 列の原文は変えない）
 *
 * ロック時間を最小にし、翻訳中の行の追加・削除・並べ替えで別の行に書かないよう 3 段階で処理する。
 * - Phase A（ロック外）: 照合キーで行を特定し、未翻訳の原文を集める（見つからない行・翻訳済みの行は数えて飛ばす）
 * - Phase B（ロック外）: 1 件ずつ翻訳する（1 件ごとに 150ms 待つ）。クォータ上限例外は即座に打ち切り、
 *   通常エラーは連続失敗上限で打ち切る（それまでに翻訳できた行は Phase C で必ず書き戻す）
 * - Phase C（withDocumentLock 内）: 拡張列を確保してからシートを読み直して行を照合し直し、C 列が Phase A の原文のままで、
 *   PM_AbstractJa がまだ空の行だけに訳を書く（翻訳中にユーザーが C 列を手で直した行や、別の操作で訳が入った行には書かない）。
 *   書き込みは連続する行ごとにまとめる
 *
 * バッチ内の全件が翻訳 API の例外で失敗したら success: false（クライアントのチャンク実行を止める）。
 * 一部だけ失敗したときは success: true のまま errorCount（上限到達時は quotaExceeded: true）で知らせる（再実行で続きから翻訳できる）。
 *
 * 基本列数は readDbRowsForTranslation と ensureExtraColumns の両方に必ず渡す
 * （PubMed_Output に DB_COLUMN_COUNT を渡すと、拡張列を見落として重複した列を足したり、K〜N 列に作ったりする）。
 *
 * @param {string} sheetName - 対象のシート名（検証済み）
 * @param {number} baseColCount - シートの基本列数（DB は DB_COLUMN_COUNT、PubMed_Output は OUTPUT_COLUMN_COUNT）
 * @param {Array<object>} targets - 検証済みの照合キー（normalizeTranslationChunkTargets の targets）
 * @param {object} [options]
 * @param {string} [options.sheetLabel] - 文中のシートの呼び方（例: データベースシート「xxx」）
 * @param {string} [options.notFoundMessage] - 開始時にシートが無いときの文（省略時は sheetLabel から組み立てる）
 * @param {string} [options.logLabel] - ログに出す関数名
 * @param {boolean} [options.collectTranslations] - true なら書き込んだ行の訳を data.translations に入れて返す
 * @return {object} { success, data?: { translatedCount, skippedCount, errorCount, abortedCount, notFoundCount, quotaExceeded, translations? }, message? }
 */
function translateAbstractsInSheetChunk(
  sheetName,
  baseColCount,
  targets,
  options,
) {
  const opts = options || {};
  const sheetLabel = opts.sheetLabel || `シート「${sheetName}」`;
  const notFoundMessage =
    opts.notFoundMessage || `指定された${sheetLabel}が見つかりません。`;
  const logLabel = opts.logLabel || "translateAbstractsInSheetChunk";
  const collectTranslations = opts.collectTranslations === true;

  let translatedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  let abortedCount = 0;
  let notFoundCount = 0;
  let quotaExceeded = false;
  let translations = [];
  const buildData = function (extra) {
    const base = {
      translatedCount: translatedCount,
      skippedCount: skippedCount,
      errorCount: errorCount,
      abortedCount: abortedCount,
      notFoundCount: notFoundCount,
      quotaExceeded: quotaExceeded,
    };
    if (collectTranslations) base.translations = translations;
    return extra ? Object.assign(base, extra) : base;
  };

  try {
    Logger.log(
      `${logLabel} 開始: sheet=${sheetName}, targets=${targets.length}件`,
    );
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheetBefore = ss.getSheetByName(sheetName);
    if (!sheetBefore) {
      return { success: false, message: notFoundMessage };
    }

    // Phase A: 照合キーで行を特定し、未翻訳の原文を集める（ロック外）
    const readBefore = readDbRowsForTranslation(sheetBefore, baseColCount);
    const rowsBefore = readBefore.rows;
    const matchBefore = findMatchingDbRowIndices(rowsBefore, targets);
    notFoundCount += matchBefore.notFoundCount;
    const candidates = [];
    matchBefore.pairs.forEach(function (pair) {
      const abstractText = rowsBefore[pair.rowIndex][DB_COL.ABSTRACT - 1];
      if (!needsTranslation(abstractText, readBefore.jaValues[pair.rowIndex])) {
        skippedCount++;
        return;
      }
      candidates.push({
        target: targets[pair.targetIndex],
        originalText: String(abstractText),
      });
    });

    // Phase B: 翻訳 API 呼び出し（ロック外。ロックを持ったまま待つと他の保存操作が 15 秒で諦めるため）
    const translatedItems = [];
    let consecutiveErrors = 0;
    let lastErrorMessage = "";
    for (let i = 0; i < candidates.length; i++) {
      if (consecutiveErrors >= TRANSLATION_CHUNK_MAX_CONSECUTIVE_ERRORS) {
        abortedCount = candidates.length - i;
        Logger.log(
          `翻訳が ${consecutiveErrors} 回連続で失敗したため、残り ${abortedCount} 件を打ち切ります。`,
        );
        break;
      }
      const original = candidates[i].originalText;
      try {
        const translated = translateTextEnToJa(original);
        consecutiveErrors = 0;
        if (translated && translated !== original) {
          translatedItems.push({
            target: candidates[i].target,
            originalText: original,
            translatedText: String(translated),
          });
        } else {
          skippedCount++;
        }
        // クォータ保護のため、結果が同一だった場合も含め一定間隔を空ける
        Utilities.sleep(150);
      } catch (translateError) {
        errorCount++;
        consecutiveErrors++;
        lastErrorMessage =
          translateError && translateError.message
            ? translateError.message
            : String(translateError);
        Logger.log("翻訳中にエラー: " + translateError);
        if (isTranslationQuotaError(translateError)) {
          quotaExceeded = true;
          abortedCount = candidates.length - (i + 1);
          Logger.log(
            `翻訳の利用上限に達したため即座に打ち切ります（残り ${abortedCount} 件、翻訳済み ${translatedItems.length} 件を書き戻します）。`,
          );
          break;
        }
        if (
          i < candidates.length - 1 &&
          consecutiveErrors < TRANSLATION_CHUNK_MAX_CONSECUTIVE_ERRORS
        ) {
          Utilities.sleep(1000);
        }
      }
    }

    // Phase C: ロック内でシートを読み直し、原文のまま・訳が未保存の行だけ PM_AbstractJa 列へ書く
    if (translatedItems.length > 0) {
      const writeResult = withDocumentLock(function () {
        const sheet = ss.getSheetByName(sheetName);
        if (!sheet) {
          return {
            success: false,
            message: `翻訳中に${sheetLabel}が見つからなくなりました。`,
          };
        }
        // 全拡張列で確保する（ABSTRACT_JA だけで呼ぶと、拡張列の無いシートで訳が基本列の直後に入り並びが崩れる）
        const extraColMap = ensureExtraColumns(
          sheet,
          EXTRA_COLUMN_IDS,
          baseColCount,
        );
        const jaCol = extraColMap.ABSTRACT_JA;
        if (!jaCol) {
          return {
            success: false,
            message: "日本語訳を保存する PM_AbstractJa 列を用意できませんでした。",
          };
        }
        const readNow = readDbRowsForTranslation(sheet, baseColCount);
        const rowsNow = readNow.rows;
        const matchNow = findMatchingDbRowIndices(
          rowsNow,
          translatedItems.map(function (item) {
            return item.target;
          }),
        );
        const writes = [];
        let changedCount = 0;
        matchNow.pairs.forEach(function (pair) {
          const item = translatedItems[pair.targetIndex];
          const current = rowsNow[pair.rowIndex][DB_COL.ABSTRACT - 1];
          // 翻訳中に C 列を手で直した行（古い原文の訳になる）と、別の操作で訳が入った行には書かない
          if (
            String(current) !== item.originalText ||
            !needsTranslation(current, readNow.jaValues[pair.rowIndex])
          ) {
            changedCount++;
            return;
          }
          writes.push({
            rowNum: pair.rowIndex + 2,
            value: sanitizeSheetTextCell(item.translatedText),
            item: item,
          });
        });

        // 連続する行ごとにまとめて書き込む（間の行のセルには触れない）
        writes.sort(function (a, b) {
          return a.rowNum - b.rowNum;
        });
        let k = 0;
        while (k < writes.length) {
          const startRow = writes[k].rowNum;
          const segValues = [[writes[k].value]];
          let m = k + 1;
          while (m < writes.length && writes[m].rowNum === startRow + (m - k)) {
            segValues.push([writes[m].value]);
            m++;
          }
          sheet
            .getRange(startRow, jaCol, segValues.length, 1)
            .setValues(segValues);
          k = m;
        }
        return {
          success: true,
          writtenItems: writes.map(function (w) {
            return w.item;
          }),
          changedCount: changedCount,
          notFoundCount: matchNow.notFoundCount,
        };
      });

      if (!writeResult || writeResult.success === false) {
        // 書き戻せなかった分は未翻訳のまま残るので、再実行で続きから翻訳できる
        errorCount += translatedItems.length;
        return {
          success: false,
          data: buildData({ writeFailed: true }),
          message:
            (writeResult && writeResult.message
              ? writeResult.message
              : "翻訳結果の書き戻しに失敗しました。") +
            "（このバッチの翻訳結果は保存されていません。再実行すると続きから翻訳します）",
        };
      }
      translatedCount = writeResult.writtenItems.length;
      skippedCount += writeResult.changedCount;
      notFoundCount += writeResult.notFoundCount;
      if (collectTranslations) {
        // 画面への反映用。照合に使った target の値と、数式化防御を通す前の訳文を返す
        translations = writeResult.writtenItems.map(function (item) {
          const t = item.target || {};
          return {
            pmid: t.pmid !== undefined && t.pmid !== null ? String(t.pmid).trim() : "",
            no: t.no !== undefined && t.no !== null ? String(t.no).trim() : "",
            text: item.translatedText,
          };
        });
      }
    }

    Logger.log(
      `${logLabel} 完了: 翻訳=${translatedCount}, スキップ=${skippedCount}, エラー=${errorCount}, 打ち切り=${abortedCount}, 行なし=${notFoundCount}, 上限到達=${quotaExceeded}`,
    );

    // 翻訳 API を 1 件も成功させられなかった（全件が例外か打ち切り）ときだけ失敗として返し、チャンク実行を止める
    if (candidates.length > 0 && errorCount + abortedCount === candidates.length) {
      if (quotaExceeded) {
        return {
          success: false,
          data: buildData(),
          message:
            "本日の翻訳上限に達しました。明日以降に再度お試しください。",
        };
      }
      return {
        success: false,
        data: buildData(),
        message:
          "アブストラクトの翻訳に失敗しました" +
          (lastErrorMessage ? "（" + lastErrorMessage + "）" : "") +
          "。翻訳の利用上限に達した可能性があります。時間をおいて再度お試しください。",
      };
    }
    return { success: true, data: buildData() };
  } catch (err) {
    Logger.log(`${logLabel}でエラー: ` + err + "\nStack: " + err.stack);
    return {
      success: false,
      data: buildData(),
      message: "翻訳処理中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [UI呼び出し用] 1 バッチ分のアブストラクトを翻訳し、訳を DB シートの PM_AbstractJa 列へ保存する（チャンク翻訳。C 列の原文は変えない）
 * 処理の段階（照合 → ロック外で翻訳 → ロック内で照合し直して書き戻す）は translateAbstractsInSheetChunk を参照。
 *
 * @param {object} params
 * @param {string} params.databaseSheet - 対象のデータベースシート名
 * @param {Array<{pmid?: string, no?: string|number, title?: string}>} params.targets - 今回のバッチの照合キー
 *   （prepareTranslationTargets の targets。最大 TRANSLATION_CHUNK_MAX_TARGETS 件）
 * @return {object} { success, data?: { translatedCount, skippedCount, errorCount, abortedCount, notFoundCount, quotaExceeded }, message? }
 */
function translateAbstractsChunk(params) {
  const safeParams = params || {};
  const sheetCheck = resolveTranslationSheetName(safeParams);
  if (!sheetCheck.ok) return sheetCheck.response;
  const dbSheetName = sheetCheck.name;

  const targetCheck = normalizeTranslationChunkTargets(safeParams.targets);
  if (!targetCheck.ok) return targetCheck.response;

  return translateAbstractsInSheetChunk(
    dbSheetName,
    DB_COLUMN_COUNT,
    targetCheck.targets,
    {
      sheetLabel: `データベースシート「${dbSheetName}」`,
      logLabel: "translateAbstractsChunk",
      collectTranslations: false,
    },
  );
}

/**
 * [ヘルパー] 一時保管シート（PubMed_Output）が別の操作で差し替わったか判定する
 * expectedSearchId と LAST_SEARCH_META の searchId のどちらも空でなく食い違うときだけ true を返す。
 * （どちらかが空なら照合を省き、行と原文の照合だけに任せる）
 * @param {string} expectedSearchId - 画面が表示している検索の searchId
 * @return {boolean}
 */
function isSearchOutputChanged(expectedSearchId) {
  const expected =
    expectedSearchId !== undefined && expectedSearchId !== null
      ? String(expectedSearchId).trim()
      : "";
  if (!expected) return false;
  const meta = loadLastSearchMeta();
  const currentSearchId =
    meta && meta.searchId ? String(meta.searchId).trim() : "";
  if (currentSearchId && currentSearchId !== expected) {
    Logger.log(
      `PubMed_Output の差し替えを検知（画面=${expected}, シート=${currentSearchId}）`,
    );
    return true;
  }
  return false;
}

/**
 * [UI呼び出し用] 検索結果（一時保管シート PubMed_Output）の 1 バッチ分のアブストラクトを翻訳し、
 * 訳を M 列（PM_AbstractJa）へ保存する（チャンク翻訳。C 列の原文は変えない）
 *
 * 照合キーはクライアントが画面上の検索結果から作る（準備用のサーバー関数は無い）。シート名はクライアントから受け取らない。
 * expectedSearchId と LAST_SEARCH_META の searchId がどちらも空でなく食い違うときは、別の操作で検索結果が
 * 差し替わったとみなし、翻訳せずに searchChanged: true を返す（どちらかが空なら照合を省き、行と原文の照合だけに任せる）。
 * 保存時は saveToDatabaseSheet が拡張列ごと写すので、ここで書いた訳は DB シートの PM_AbstractJa へ引き継がれる。
 *
 * @param {object} params
 * @param {Array<{pmid: string, no: string|number}>} params.targets - 今回のバッチの照合キー（最大 TRANSLATION_CHUNK_MAX_TARGETS 件）
 * @param {string} [params.expectedSearchId] - 画面が表示している検索の searchId
 * @return {object} { success, data?: { translatedCount, skippedCount, errorCount, abortedCount, notFoundCount, quotaExceeded,
 *   translations: Array<{pmid: string, no: string, text: string}>, searchChanged?: boolean }, message? }
 *   translations は実際に書き込んだ行の訳だけ（翻訳中に直された行・別の操作で訳が入った行・見つからなかった行は含めない）
 */
function translateSearchOutputAbstractsChunk(params) {
  const safeParams = params || {};
  const targetCheck = normalizeTranslationChunkTargets(safeParams.targets);
  if (!targetCheck.ok) return targetCheck.response;

  if (isSearchOutputChanged(safeParams.expectedSearchId)) {
    return {
      success: false,
      data: { searchChanged: true },
      message:
        "検索結果が別の操作で更新されたため、翻訳を中止しました。検索結果を読み込み直してから、もう一度お試しください。",
    };
  }

  return translateAbstractsInSheetChunk(
    SHEET_NAMES.OUTPUT,
    OUTPUT_COLUMN_COUNT,
    targetCheck.targets,
    {
      sheetLabel: "一時保管シート（PubMed_Output）",
      notFoundMessage:
        "一時保管シート（PubMed_Output）が見つかりません。もう一度検索してください。",
      logLabel: "translateSearchOutputAbstractsChunk",
      collectTranslations: true,
    },
  );
}

/**
 * [ヘルパー] 単独翻訳（translateSingleAbstract）の保存先パラメータを検証して解決する
 * source が未指定または空文字ならシートに触れない純粋翻訳モードを返す。
 * @param {object} safeParams
 * @return {{ ok: boolean, shouldSave?: boolean, source?: string, sheetName?: string, baseColCount?: number,
 *   sheetLabel?: string, expectedSearchId?: string, target?: object, response?: object }}
 */
function resolveSingleTranslationSaveContext(safeParams) {
  const source =
    safeParams.source !== undefined && safeParams.source !== null
      ? String(safeParams.source).trim()
      : "";
  if (!source) {
    return { ok: true, shouldSave: false };
  }
  if (source !== "search" && source !== "database") {
    return {
      ok: false,
      response: {
        success: false,
        message: "保存先の指定が正しくありません。",
      },
    };
  }
  const target = safeParams.target;
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return {
      ok: false,
      response: {
        success: false,
        message: "翻訳対象の論文情報が指定されていません。",
      },
    };
  }

  if (source === "database") {
    const sheetCheck = resolveTranslationSheetName(safeParams);
    if (!sheetCheck.ok) return sheetCheck;
    return {
      ok: true,
      shouldSave: true,
      source: "database",
      sheetName: sheetCheck.name,
      baseColCount: DB_COLUMN_COUNT,
      sheetLabel: `データベースシート「${sheetCheck.name}」`,
      expectedSearchId: "",
      target: target,
    };
  }

  const expectedSearchId =
    safeParams.expectedSearchId !== undefined &&
    safeParams.expectedSearchId !== null
      ? String(safeParams.expectedSearchId).trim()
      : "";
  return {
    ok: true,
    shouldSave: true,
    source: "search",
    sheetName: SHEET_NAMES.OUTPUT,
    baseColCount: OUTPUT_COLUMN_COUNT,
    sheetLabel: "一時保管シート（PubMed_Output）",
    expectedSearchId: expectedSearchId,
    target: target,
  };
}

/**
 * [UI呼び出し用] 1 件のアブストラクトを英語から日本語へ対訳し、保存先指定時は PM_AbstractJa 列へ保存する
 * - source が未指定・空のときは従来どおりシート・ロックに一切触れない純粋翻訳モード。
 * - source が "search" / "database" のときは 3 段階で処理する:
 *   Phase A（ロック外・事前確認）: 既存訳があれば翻訳 API を呼ばずに返す。差し替え・行消失・原文変更は一時表示へ倒す
 *   Phase B（ロック外・翻訳）: LanguageApp で英語→日本語へ翻訳する
 *   Phase C（withDocumentLock 内・書き戻し）: 再照合のうえで全拡張列を確保し、PM_AbstractJa へ書く
 *     （Phase A/C は needsTranslation ではなく原文一致＋PM_AbstractJa 空判定。日本語が少し混ざる英文抄録も保存するため）
 * - 保存できない事情（差し替え・シート/行消失・原文変更・翻訳結果が原文と同じ・ロック失敗・書き込み例外）でも、
 *   翻訳済みの訳文は捨てずに saved: false と saveWarning 付きで返して一時表示へフォールバックする。
 *
 * @param {object} params - UIからのパラメータ
 * @param {string} params.text - 翻訳対象の英語アブストラクト文字列
 * @param {string} [params.source] - 保存先種別（"search" | "database"。省略時はシート保存しない）
 * @param {string} [params.databaseSheet] - source="database" のときの対象 DB シート名
 * @param {{pmid?: string, no?: string|number, title?: string}} [params.target] - 行照合キー
 * @param {string} [params.expectedSearchId] - source="search" のときの検索 ID（差し替え検知用）
 * @return {object} { success: boolean, data?: { translated: string, saved?: boolean, alreadySaved?: boolean,
 *   saveFailedReason?: string, saveWarning?: string, quotaExceeded?: boolean }, message?: string }
 */
function translateSingleAbstract(params) {
  const safeParams = params || {};
  const rawText =
    typeof safeParams.text === "string" ? safeParams.text.trim() : "";

  if (!rawText || isEmptyAbstract(rawText)) {
    return {
      success: false,
      message: "翻訳対象のアブストラクトが指定されていません。",
    };
  }
  if (rawText.length > SINGLE_TRANSLATION_MAX_CHARS) {
    return {
      success: false,
      message:
        "アブストラクトが長すぎるため翻訳できません（上限 " +
        SINGLE_TRANSLATION_MAX_CHARS +
        " 文字）。",
    };
  }

  const saveCtx = resolveSingleTranslationSaveContext(safeParams);
  if (!saveCtx.ok) return saveCtx.response;

  // 保存先未指定: 従来どおりシートやロックに一切触れない純粋翻訳モード
  if (!saveCtx.shouldSave) {
    try {
      Logger.log("translateSingleAbstract 開始: " + rawText.length + "文字");
      const translated = translateTextEnToJa(rawText);
      const translatedStr =
        translated !== null && translated !== undefined ? String(translated) : "";
      if (!translatedStr.trim()) {
        Logger.log("translateSingleAbstract 応答が空のためエラーを返却します。");
        return {
          success: false,
          message: "翻訳結果を取得できませんでした。時間をおいて再度お試しください。",
        };
      }
      Logger.log("translateSingleAbstract 完了: " + translatedStr.length + "文字");
      return {
        success: true,
        data: {
          translated: translatedStr,
        },
      };
    } catch (err) {
      Logger.log(
        "translateSingleAbstractでエラー: " + err + "\nStack: " + err.stack,
      );
      if (isTranslationQuotaError(err)) {
        return {
          success: false,
          data: { quotaExceeded: true },
          message: "本日の翻訳上限に達しました。明日以降に再度お試しください。",
        };
      }
      const errMsg = err && err.message ? err.message : String(err);
      return {
        success: false,
        message: "翻訳中にエラーが発生しました: " + errMsg,
      };
    }
  }

  // --- 保存先指定時: Phase A（ロック外・事前確認） ---
  let preSkipReason = "";
  let preSkipWarning = "";
  try {
    Logger.log(
      `translateSingleAbstract 開始: source=${saveCtx.source}, sheet=${saveCtx.sheetName}, ${rawText.length}文字`,
    );
    if (
      saveCtx.source === "search" &&
      isSearchOutputChanged(saveCtx.expectedSearchId)
    ) {
      preSkipReason = "searchChanged";
      preSkipWarning =
        "検索結果が別の操作で更新されていたためシートには保存せず、一時表示しました。";
    } else {
      const sheetBefore = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(
        saveCtx.sheetName,
      );
      if (!sheetBefore) {
        preSkipReason = "sheetNotFound";
        preSkipWarning = `${saveCtx.sheetLabel}が見つからないためシートには保存せず、一時表示しました。`;
      } else {
        const readBefore = readDbRowsForTranslation(
          sheetBefore,
          saveCtx.baseColCount,
        );
        const matchBefore = findMatchingDbRowIndices(readBefore.rows, [
          saveCtx.target,
        ]);
        if (matchBefore.pairs.length === 0) {
          preSkipReason = "notFound";
          preSkipWarning = `該当する論文が${saveCtx.sheetLabel}に見つからないためシートには保存せず、一時表示しました。`;
        } else {
          const rowIndex = matchBefore.pairs[0].rowIndex;
          const sheetAbstract = String(
            readBefore.rows[rowIndex][DB_COL.ABSTRACT - 1] || "",
          ).trim();
          const existingJa = String(readBefore.jaValues[rowIndex] || "").trim();
          if (sheetAbstract !== rawText) {
            preSkipReason = "abstractChanged";
            preSkipWarning =
              "シート側のアブストラクトが変更されていたためシートには保存せず、一時表示しました。";
          } else if (existingJa !== "") {
            Logger.log(
              `translateSingleAbstract 完了（既存訳を再利用）: sheet=${saveCtx.sheetName}, row=${rowIndex + 2}`,
            );
            return {
              success: true,
              data: {
                translated: existingJa,
                saved: true,
                alreadySaved: true,
              },
            };
          }
        }
      }
    }
  } catch (readErr) {
    Logger.log(
      "translateSingleAbstract 事前確認でエラー（翻訳は継続）: " +
        readErr +
        "\nStack: " +
        readErr.stack,
    );
    preSkipReason = "readError";
    preSkipWarning =
      "シートの確認中にエラーが発生したため保存せず、一時表示しました。";
  }

  // --- Phase B（ロック外・翻訳 API 呼び出し） ---
  let translatedStr = "";
  try {
    const translated = translateTextEnToJa(rawText);
    translatedStr =
      translated !== null && translated !== undefined ? String(translated) : "";
    if (!translatedStr.trim()) {
      Logger.log("translateSingleAbstract 応答が空のためエラーを返却します。");
      return {
        success: false,
        message: "翻訳結果を取得できませんでした。時間をおいて再度お試しください。",
      };
    }
  } catch (err) {
    Logger.log(
      "translateSingleAbstractでエラー: " + err + "\nStack: " + err.stack,
    );
    if (isTranslationQuotaError(err)) {
      return {
        success: false,
        data: { quotaExceeded: true },
        message: "本日の翻訳上限に達しました。明日以降に再度お試しください。",
      };
    }
    const errMsg = err && err.message ? err.message : String(err);
    return {
      success: false,
      message: "翻訳中にエラーが発生しました: " + errMsg,
    };
  }

  // 原文と同じ結果（翻訳されなかった）を PM_AbstractJa に保存すると「翻訳済み」扱いになり、
  // 以後の一括翻訳の対象から外れてしまうため保存しない（translateAbstractsInSheetChunk と同じ基準）
  if (!preSkipReason && translatedStr.trim() === rawText) {
    preSkipReason = "unchanged";
    preSkipWarning =
      "翻訳結果が原文と同じだったためシートには保存せず、一時表示しました。";
  }

  if (preSkipReason) {
    Logger.log(
      `translateSingleAbstract 完了（一時表示）: reason=${preSkipReason}, ${translatedStr.length}文字`,
    );
    return {
      success: true,
      data: {
        translated: translatedStr,
        saved: false,
        saveFailedReason: preSkipReason,
        saveWarning: preSkipWarning,
      },
    };
  }

  // --- Phase C（withDocumentLock 内・再照合して PM_AbstractJa へ保存） ---
  let writeResult = null;
  try {
    writeResult = withDocumentLock(function () {
      if (
        saveCtx.source === "search" &&
        isSearchOutputChanged(saveCtx.expectedSearchId)
      ) {
        return {
          success: true,
          saved: false,
          reason: "searchChanged",
          warning:
            "翻訳中に検索結果が別の操作で更新されたためシートには保存せず、一時表示しました。",
        };
      }
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const sheet = ss.getSheetByName(saveCtx.sheetName);
      if (!sheet) {
        return {
          success: true,
          saved: false,
          reason: "sheetNotFound",
          warning: `翻訳中に${saveCtx.sheetLabel}が見つからなくなったためシートには保存せず、一時表示しました。`,
        };
      }
      const readNow = readDbRowsForTranslation(sheet, saveCtx.baseColCount);
      const matchNow = findMatchingDbRowIndices(readNow.rows, [saveCtx.target]);
      if (matchNow.pairs.length === 0) {
        return {
          success: true,
          saved: false,
          reason: "notFound",
          warning: `翻訳中に該当する論文が${saveCtx.sheetLabel}から見つからなくなったためシートには保存せず、一時表示しました。`,
        };
      }
      const rowIndex = matchNow.pairs[0].rowIndex;
      const currentAbstract = String(
        readNow.rows[rowIndex][DB_COL.ABSTRACT - 1] || "",
      ).trim();
      const currentJa = String(readNow.jaValues[rowIndex] || "").trim();
      if (currentAbstract !== rawText) {
        return {
          success: true,
          saved: false,
          reason: "abstractChanged",
          warning:
            "翻訳中にシート側のアブストラクトが変更されたためシートには保存せず、一時表示しました。",
        };
      }
      if (currentJa !== "") {
        return {
          success: true,
          saved: true,
          alreadySaved: true,
          translated: currentJa,
        };
      }
      // 必ず全拡張列で確保する（ABSTRACT_JA だけで呼ぶと拡張列の無いシートで並びが崩れる）
      const extraColMap = ensureExtraColumns(
        sheet,
        EXTRA_COLUMN_IDS,
        saveCtx.baseColCount,
      );
      const jaCol = extraColMap.ABSTRACT_JA;
      if (!jaCol) {
        return {
          success: true,
          saved: false,
          reason: "writeError",
          warning:
            "日本語訳を保存する PM_AbstractJa 列を用意できなかったため、一時表示しました。",
        };
      }
      sheet
        .getRange(rowIndex + 2, jaCol, 1, 1)
        .setValue(sanitizeSheetTextCell(translatedStr));
      return {
        success: true,
        saved: true,
        alreadySaved: false,
        translated: translatedStr,
      };
    });
  } catch (writeErr) {
    Logger.log(
      "translateSingleAbstract 書き戻しでエラー: " +
        writeErr +
        "\nStack: " +
        writeErr.stack,
    );
    return {
      success: true,
      data: {
        translated: translatedStr,
        saved: false,
        saveFailedReason: "writeError",
        saveWarning:
          "シートへの保存中にエラーが発生したため、日本語訳を一時表示しました。",
      },
    };
  }

  if (!writeResult || writeResult.success === false) {
    return {
      success: true,
      data: {
        translated: translatedStr,
        saved: false,
        saveFailedReason: "lockFailed",
        saveWarning:
          "他の操作がシートを更新中のため日本語訳を保存できず、一時表示しました。",
      },
    };
  }

  if (writeResult.saved === true) {
    Logger.log(
      `translateSingleAbstract 完了（シート保存済み）: sheet=${saveCtx.sheetName}, alreadySaved=${!!writeResult.alreadySaved}, ${writeResult.translated.length}文字`,
    );
    return {
      success: true,
      data: {
        translated: writeResult.translated,
        saved: true,
        alreadySaved: !!writeResult.alreadySaved,
      },
    };
  }

  Logger.log(
    `translateSingleAbstract 完了（一時表示）: reason=${writeResult.reason}, ${translatedStr.length}文字`,
  );
  return {
    success: true,
    data: {
      translated: translatedStr,
      saved: false,
      saveFailedReason: writeResult.reason || "writeError",
      saveWarning:
        writeResult.warning ||
        "シートへ保存できなかったため、日本語訳を一時表示しました。",
    },
  };
}
