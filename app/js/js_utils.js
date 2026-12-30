// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_utils.js
 * 責務: 汎用ユーティリティ関数（Markdown除去・外部通信の再試行・ScriptCache の読み書きなど）と、
 *   論文 URL の組み立て・URL からの ID（PMID / PMCID / DOI）の抽出
 * 依存: js_config.js（関数の中でだけ参照する）
 */

/**
 * Markdown書式を除去する関数（文章としての LLM 出力向け）
 *
 * 強調記号（* と _）は、単語の外側にあるものだけを除去する。
 * 単語の途中にある記号（IL_6, TNF_alpha, diabet* など）は意味を持つので残す。
 * PubMed 検索式には使わないこと（cleanSearchFormula を使う）。
 *
 * @param {string} text - LLMから出力されたテキスト
 * @return {string} Markdown書式を除去したテキスト
 */
function removeMarkdown(text) {
  // 見出し（# の後のスペースと文字）を削除
  text = text.replace(/^#+\s+/gm, "");
  // 水平線（---, *** , ___）を削除
  text = text.replace(/^(---|[*]{3}|___)$/gm, "");
  // 太字の削除： **text** または __text__（単語の途中の __ は対象外）
  text = text.replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "$1");
  text = text.replace(/(^|[^\w])__(?=\S)([^_\n]+?)__(?!\w)/gm, "$1$2");
  // 斜体の削除： *text* または _text_（記号の外側が単語文字なら対象外）
  text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)\*(?![\w*])/gm, "$1$2");
  text = text.replace(/(^|[^\w])_(?=\S)([^_\n]+?)_(?!\w)/gm, "$1$2");
  // 引用記号（> の後のスペース）を削除
  text = text.replace(/^>\s+/gm, "");
  // 番号付きリストの番号を削除（1〜2桁のみ。行頭の「2020. 」のような年は残す）
  text = text.replace(/^\d{1,2}\.\s+/gm, "");
  // 箇条書きの記号（* または - の後のスペース）を削除
  text = text.replace(/^[\*\-]\s+/gm, "");
  // 画像の代替テキストのみを残す：![alt](URL)（リンクより先に処理する）
  text = text.replace(/\!\[(.*?)\]\(.*?\)/g, "$1");
  // リンクの表示テキストのみを残す：[text](URL)
  text = text.replace(/\[(.*?)\]\(.*?\)/g, "$1");
  // インラインコードのバッククオートを削除
  text = text.replace(/`(.*?)`/g, "$1");
  // 取り消し線の削除
  text = text.replace(/~~(.*?)~~/g, "$1");

  return text.trim();
}

/**
 * LLM が出力した PubMed 検索式を整形する
 *
 * removeMarkdown() と違い、強調記号の除去はしない。検索式では
 * * が前方一致、_ が語の一部として意味を持つため。
 * コードフェンス・前後のバッククオート・改行だけを取り除く。
 *
 * @param {string} text - LLMから出力された検索式
 * @return {string} 整形後の検索式（空なら ""）
 */
function cleanSearchFormula(text) {
  if (!text) return "";
  let formula = String(text);
  // ```lang ... ``` のコードフェンスを外す
  formula = formula.replace(/^\s*```[^\n]*\n?/, "").replace(/\n?```\s*$/, "");
  // 全体を囲むインラインコードのバッククオートを外す
  formula = formula.trim().replace(/^`+|`+$/g, "");
  // 改行や連続する空白は 1 つの空白にまとめる
  return formula.replace(/\s+/g, " ").trim();
}

/**
 * 単独サロゲート（対になっていない壊れた文字）だけを取り除く。正しい組（絵文字など）は残す
 * 単独サロゲートが残っていると encodeURIComponent が例外を投げ、NCBI へ送れない。
 * @param {string} text
 * @return {string}
 */
function removeLoneSurrogates(text) {
  return String(text || "").replace(
    /[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g,
    function (m) {
      return m.length === 2 ? m : "";
    },
  );
}

/**
 * アブストラクトが実質的に空（未入力・非文字列・欠損プレースホルダー文字列）かを判定する
 * @param {any} text - アブストラクトの値
 * @return {boolean} 空またはプレースホルダーなら true
 */
function isEmptyAbstract(text) {
  if (text === null || text === undefined || typeof text !== "string") {
    return true;
  }
  const trimmed = text.trim();
  if (trimmed === "") return true;
  const markers = PLACEHOLDER_VALUES.EMPTY_ABSTRACT_MARKERS;
  const lower = trimmed.toLowerCase();
  for (let i = 0; i < markers.length; i++) {
    if (lower === markers[i].toLowerCase()) return true;
  }
  return false;
}

/**
 * 文字列の UTF-8 エンコード時のバイト長を返す（純粋関数・GAS/Node 共通）
 * ScriptProperties の 1 値上限（9 KB）などのバイト長検査に使用する。
 * 日本語などのマルチバイト文字やサロゲートペア（4 バイト文字）も正確に数える。
 *
 * @param {string} text - 対象文字列
 * @return {number} UTF-8 バイト長（文字列でない場合は 0）
 */
function getUtf8ByteLength(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      // 単独サロゲートは UTF-8 変換時に置換文字 U+FFFD（3 バイト）になる
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * スプレッドシートの 1 セル文字数上限（50,000 文字）以内に収まるよう切り詰める
 * 上限超過による setValues() 失敗（履歴欠落など）を防ぐ。
 * @param {string} str
 * @param {number} [maxChars=SHEET_CELL_MAX_CHARS]
 * @return {string}
 */
function truncateSheetCellText(str, maxChars) {
  const limit =
    typeof maxChars === "number" && maxChars > 0
      ? maxChars
      : SHEET_CELL_MAX_CHARS;
  if (typeof str !== "string" || str.length <= limit) return str;
  const suffix = " ... (truncated)";
  const cutLen = Math.max(0, limit - suffix.length);
  return str.slice(0, cutLen) + suffix;
}

/**
 * スプレッドシートのテキストセル書き込み時に、数式として誤解釈されるのを防ぐ
 * 先頭（先頭空白を含む）が =, +, -, @ で始まる文字列にシングルクォート (') を前置する。
 * Google Sheets は先頭の ' をテキスト指定子として扱い、getValues() 時には元の文字列を返す。
 * 1 セル上限（50,000 文字）を超える文字列は安全に切り詰める。
 * URL 列や数値列には使わず、テキスト列（PubMed 由来・ユーザー入力とも）に適用する。
 * @param {any} value - 書き込むセル値
 * @return {any} サニタイズ済みの値
 */
function sanitizeSheetTextCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") return value;
  const needsQuote = /^\s*[=+\-@]/.test(value);
  // 先頭 ' を前置する場合は、前置後も含めて SHEET_CELL_MAX_CHARS 以内に収める
  const maxBody = needsQuote ? SHEET_CELL_MAX_CHARS - 1 : SHEET_CELL_MAX_CHARS;
  const safe = truncateSheetCellText(value, maxBody);
  return needsQuote ? "'" + safe : safe;
}

/**
 * スプレッドシートのタイムゾーンを安全に取得する（取得できない場合は Asia/Tokyo）
 * @param {Spreadsheet} [ss] - スプレッドシートオブジェクト
 * @return {string} IANA タイムゾーン名
 */
function getSpreadsheetTimeZoneSafe(ss) {
  try {
    if (ss && typeof ss.getSpreadsheetTimeZone === "function") {
      const tz = ss.getSpreadsheetTimeZone();
      if (tz) return tz;
    }
  } catch (err) {
    Logger.log("スプレッドシートのタイムゾーン取得に失敗: " + err);
  }
  return "Asia/Tokyo";
}

/**
 * Utilities.formatDate が使えない環境向けのタイムゾーン付き日付整形フォールバック
 * @param {Date} date
 * @param {string} timeZone
 * @param {string} format
 * @return {string}
 */
function formatDateWithTimeZoneFallback(date, timeZone, format) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = {};
  parts.forEach(function (p) {
    map[p.type] = p.value;
  });
  const hour = map.hour === "24" ? "00" : map.hour;
  if (format === "yyyy/MM/dd") {
    return `${map.year}/${map.month}/${map.day}`;
  }
  if (format === "yyyy-MM-dd HH:mm:ss") {
    return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * スプレッドシートから読んだ日付セル値をタイムゾーンずれなく文字列へ正規化する
 *
 * Date 型の場合は Utilities.formatDate() を使ってスプレッドシートのタイムゾーンで整形し、
 * toISOString()（UTC）経由による JST 等での 1 日ズレを防ぐ。
 * 文字列の場合は YYYY-M-D / YYYY/M/D 等を指定フォーマットへ揃える。
 *
 * @param {any} value - シートから読んだ値（Date または文字列）
 * @param {string} [timeZone="Asia/Tokyo"] - タイムゾーン
 * @param {string} [format="yyyy-MM-dd"] - 出力フォーマット（"yyyy-MM-dd" / "yyyy/MM/dd" 等）
 * @return {string} 正規化後の日付文字列（空なら ""）
 */
function normalizeSheetDateString(value, timeZone, format) {
  if (value === null || value === undefined || value === "") return "";
  const tz = timeZone || "Asia/Tokyo";
  const fmt = format || "yyyy-MM-dd";

  if (value instanceof Date) {
    if (isNaN(value.getTime())) return "";
    if (
      typeof Utilities !== "undefined" &&
      Utilities &&
      typeof Utilities.formatDate === "function"
    ) {
      return Utilities.formatDate(value, tz, fmt);
    }
    return formatDateWithTimeZoneFallback(value, tz, fmt);
  }

  const str = String(value).trim();
  if (!str) return "";

  // タイムゾーン付き ISO 8601 日時文字列（例: "2026-12-06T15:00:00.000Z"）は
  // 先頭日付を切り取らず Date として解釈し、指定タイムゾーンで整形する（1 日ズレ防止）
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const parsedIso = new Date(str);
    if (!isNaN(parsedIso.getTime())) {
      if (
        typeof Utilities !== "undefined" &&
        Utilities &&
        typeof Utilities.formatDate === "function"
      ) {
        return Utilities.formatDate(parsedIso, tz, fmt);
      }
      return formatDateWithTimeZoneFallback(parsedIso, tz, fmt);
    }
  }

  const ymd = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (ymd) {
    const yyyy = ymd[1];
    const mm = ymd[2].padStart(2, "0");
    const dd = ymd[3].padStart(2, "0");
    if (fmt === "yyyy/MM/dd") return `${yyyy}/${mm}/${dd}`;
    if (fmt === "yyyy-MM-dd") return `${yyyy}-${mm}-${dd}`;
  }
  return str;
}

/**
 * スプレッドシートのセル値を google.script.run で安全に返せる値へ変換する
 *
 * google.script.run は Date オブジェクトを含む戻り値のシリアライズに失敗し、
 * クライアントへ null を渡してしまう。日付セルは ISO 文字列へ変換する。
 *
 * @param {any} value - シートから読んだセルの値
 * @return {any} シリアライズ可能な値
 */
function serializeSheetCellValue(value) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? "" : value.toISOString();
  }
  return value;
}

/**
 * システム用シートかどうかを判定する
 * @param {string} sheetName - シート名
 * @return {boolean}
 */
function isSystemSheetName(sheetName) {
  return SYSTEM_SHEET_NAMES.indexOf(String(sheetName || "").trim()) !== -1;
}

/**
 * 新規作成・コピー先のシート名を検証する
 * @param {string} sheetName - 検証するシート名（トリム済み）
 * @return {string|null} エラーメッセージ。問題なければ null
 */
function validateNewSheetName(sheetName) {
  if (!sheetName) {
    return "シート名が入力されていません。";
  }
  if (sheetName.length > MAX_SHEET_NAME_LENGTH) {
    return (
      "シート名は " +
      MAX_SHEET_NAME_LENGTH +
      " 文字以内で指定してください。"
    );
  }
  if (isSystemSheetName(sheetName)) {
    return "「" + sheetName + "」はシステム用シート名のため使用できません。";
  }
  return null;
}

/**
 * ドキュメントロックを取得して処理を実行する（同時書き込みによる破損・競合防止）
 *
 * テスト環境などで LockService が未定義の場合はロックをスキップしてそのまま実行する。
 *
 * シートへの書き込みは GAS が後でまとめて反映することがあるため、解放する前に SpreadsheetApp.flush() で確定させる
 * （確定前に解放すると、次にロックを取った処理が書き込み前の内容を読み、No. の重複や二重保存が起きうる）。
 *
 * ロックを取れなかったときは例外ではなく { success: false, message } を返すので、呼び出し元は必ず戻り値を確かめる。
 *
 * @param {function(): T} fn - ロック内で実行する処理
 * @param {number} [timeoutMs=SHEET_LOCK_TIMEOUT_MS] - ロック待機時間（ミリ秒）
 * @return {T} fn の戻り値（ロック取得失敗時は { success: false, message }）。fn と flush の例外はそのまま投げる
 * @template T
 */
function withDocumentLock(fn, timeoutMs) {
  if (
    typeof LockService === "undefined" ||
    !LockService ||
    typeof LockService.getDocumentLock !== "function"
  ) {
    return fn();
  }
  const lock = LockService.getDocumentLock();
  const waitMs =
    typeof timeoutMs === "number" && timeoutMs > 0
      ? timeoutMs
      : SHEET_LOCK_TIMEOUT_MS;
  if (!lock.tryLock(waitMs)) {
    Logger.log("ドキュメントロックの取得がタイムアウトしました (" + waitMs + "ms)");
    return {
      success: false,
      message:
        "他の操作がスプレッドシートを更新中です。少し待ってから再度お試しください。",
    };
  }
  try {
    let result;
    try {
      result = fn();
    } catch (err) {
      // 例外で抜けるときも、それまでの書き込みを確定させてから解放する（元の例外を優先し、ここの失敗は記録だけする）
      try {
        SpreadsheetApp.flush();
      } catch (flushErr) {
        Logger.log("ロック解放前の書き込みの確定に失敗: " + flushErr);
      }
      throw err;
    }
    // fn の catch の外で呼ぶ（失敗した flush をもう一度待たないように）
    SpreadsheetApp.flush();
    return result;
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {
      Logger.log("ロック解放中にエラー: " + releaseErr);
    }
  }
}

/**
 * HTTP レスポンスヘッダーから大文字小文字を区別せずに値を取得する
 * @param {object} headers - response.getHeaders() の戻り値
 * @param {string} targetName - 検索するヘッダー名（例: "Retry-After"）
 * @return {string|null} 見つかった値。無ければ null
 */
function getHeaderIgnoreCase(headers, targetName) {
  if (!headers || typeof headers !== "object") return null;
  const lower = String(targetName).toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) {
      const val = headers[keys[i]];
      return val === undefined || val === null ? null : String(val);
    }
  }
  return null;
}

/**
 * Retry-After ヘッダー値（秒数または HTTP-date）を待機ミリ秒へ変換する
 * @param {string|null} headerValue - Retry-After の値
 * @return {number|null} ミリ秒。解釈できなければ null
 */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return sec > 0 ? Math.round(sec * 1000) : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!isNaN(parsedDate)) {
    const diff = parsedDate - Date.now();
    return diff > 0 ? diff : null;
  }
  return null;
}

/**
 * 文字列に混ざった API キーを *** に置き換える
 *
 * 例外の文には URL（NCBI は api_key を含む）が、外部 API のエラー応答には送ったキーが、そのまま入ることがある。
 * 保存済みのキーの値を探して伏せ、読み込めないときに備えて api_key=... / "api-key":"..." の形も伏せる。
 * @param {*} text
 * @return {string}
 */
function maskApiKeys(text) {
  let masked = String(text);
  try {
    const props = PropertiesService.getScriptProperties();
    [PROP_KEYS.GEMINI_API_KEY, PROP_KEYS.NCBI_API_KEY].forEach(function (name) {
      const key = String(props.getProperty(name) || "").trim();
      if (!key) return;
      // URL の中ではエンコードされた形で入る
      [key, encodeURIComponent(key)].forEach(function (value) {
        masked = masked.split(value).join("***");
      });
    });
  } catch (err) {
    Logger.log("伏せ字にする API キーの読み込みに失敗（形だけで判定して続行）: " + err);
  }
  return masked.replace(
    /(api[_-]?key["']?\s*[=:]\s*["']?)[^\s"'&,;)}\]]+/gi,
    "$1***",
  );
}

/**
 * API キーを伏せてからログに書く（例外の文や外部 API の応答を記録するときは、Logger.log の代わりにこれを使う）
 * @param {*} message
 */
function logWithMaskedApiKeys(message) {
  Logger.log(maskApiKeys(message));
}

/** 再試行する HTTP ステータス（レート制限と一時的なサーバーエラー） */
const RETRYABLE_HTTP_CODES = [429, 500, 502, 503, 504];

/**
 * UrlFetchApp.fetch を、一時的なエラーのときだけ間隔を延ばしながら再試行する
 *
 * - 再試行するのは RETRYABLE_HTTP_CODES の応答と、通信自体の例外（タイムアウトなど）
 * - shouldRetry が指定されている場合、RETRYABLE_HTTP_CODES に該当しても false を返したら再試行せず応答を返す
 * - 待ち時間は 1 秒 → 2 秒（Retry-After ヘッダーがあればそれを使う。上限 10 秒）
 * - 最後の応答はそのまま返す（呼び出し元がレスポンスコードを確認する）。最後の例外は投げ直す
 * - muteHttpExceptions: true を既定で付与する
 *
 * @param {string} url - リクエスト URL
 * @param {object} options - UrlFetchApp.fetch のオプション
 * @param {string} label - ログ用の名前（例: "Gemini", "eSearch"）
 * @param {number} [maxAttempts=3] - 最大試行回数
 * @param {function(HTTPResponse): boolean} [shouldRetry] - 応答内容を見て再試行可否を返す任意関数（false で中断）
 * @return {HTTPResponse} 最後の応答
 */
function fetchWithRetry(url, options, label, maxAttempts, shouldRetry) {
  const attempts = Math.max(1, Number(maxAttempts) || 3);
  const fetchOptions = Object.assign({ muteHttpExceptions: true }, options || {});
  const hasShouldRetry = typeof shouldRetry === "function";
  for (let attempt = 1; ; attempt++) {
    let response = null;
    try {
      response = UrlFetchApp.fetch(url, fetchOptions);
    } catch (err) {
      if (attempt >= attempts) throw err;
      logWithMaskedApiKeys(
        `${label}: 通信エラーのため再試行 (${attempt}/${attempts}): ${err}`,
      );
      Utilities.sleep(Math.min(1000 * Math.pow(2, attempt - 1), 10000));
      continue;
    }
    const code = response.getResponseCode();
    if (RETRYABLE_HTTP_CODES.indexOf(code) === -1 || attempt >= attempts) {
      return response;
    }
    if (hasShouldRetry) {
      let retryAllowed = true;
      try {
        retryAllowed = shouldRetry(response) !== false;
      } catch (judgeErr) {
        Logger.log(
          `${label}: 再試行判定で例外が発生したため再試行を継続します: ${judgeErr}`,
        );
      }
      if (!retryAllowed) {
        Logger.log(
          `${label}: HTTP ${code} ですが再試行対象外のため中断します`,
        );
        return response;
      }
    }
    let waitMs = 1000 * Math.pow(2, attempt - 1);
    const retryAfterMs = parseRetryAfterMs(
      getHeaderIgnoreCase(response.getHeaders(), "Retry-After"),
    );
    if (retryAfterMs !== null) waitMs = retryAfterMs;
    waitMs = Math.min(waitMs, 10000);
    Logger.log(
      `${label}: HTTP ${code} のため ${waitMs}ms 後に再試行 (${attempt}/${attempts})`,
    );
    Utilities.sleep(waitMs);
  }
}

/**
 * ScriptCache を返す（CacheService が使えなければ null。getScriptCache() の例外は呼び出し元へ投げる）
 * @return {object|null}
 */
function getScriptCacheOrNull() {
  if (
    typeof CacheService === "undefined" ||
    !CacheService ||
    typeof CacheService.getScriptCache !== "function"
  ) {
    return null;
  }
  return CacheService.getScriptCache() || null;
}

/**
 * ScriptCache の値を読む（無い・期限切れ・CacheService が使えない・例外時は null。例外を投げない）
 * @param {string} key
 * @param {string} errorLabel - 例外時のログの見出し
 * @return {string|null}
 */
function readScriptCacheValue(key, errorLabel) {
  try {
    const cache = getScriptCacheOrNull();
    if (!cache || typeof cache.get !== "function") return null;
    return cache.get(key);
  } catch (err) {
    Logger.log(errorLabel + ": " + err);
    return null;
  }
}

/**
 * ScriptCache に値を期限付きで書く（CacheService が使えない・例外時は書かずに false。例外を投げない）
 * @param {string} key
 * @param {string} value
 * @param {number} ttlSec - 有効期限（秒。1〜21600 の範囲で渡す）
 * @param {string} errorLabel - 例外時のログの見出し
 * @return {boolean} 書けたら true
 */
function writeScriptCacheValue(key, value, ttlSec, errorLabel) {
  try {
    const cache = getScriptCacheOrNull();
    if (!cache || typeof cache.put !== "function") return false;
    cache.put(key, value, ttlSec);
    return true;
  } catch (err) {
    Logger.log(errorLabel + ": " + err);
    return false;
  }
}

/**
 * ScriptCache の値を消す（CacheService が使えない・例外時は何もしない。例外を投げない）
 * @param {string[]} keys
 * @param {string} errorLabel - 例外時のログの見出し
 */
function removeScriptCacheValues(keys, errorLabel) {
  try {
    const cache = getScriptCacheOrNull();
    if (!cache || typeof cache.remove !== "function") return;
    keys.forEach(function (key) {
      cache.remove(key);
    });
  } catch (err) {
    Logger.log(errorLabel + ": " + err);
  }
}

// ============================================================
// 論文 URL・ID 変換
// ============================================================

/**
 * [ヘルパー] PMID / PMCID / DOI からリンク用の完全な URL を組み立てる
 * 検索結果・PubMed_Output・DB シートの URL はすべてここで作る（URL の形式を 1 か所にまとめる）。
 * 不正値（空文字や数値以外の PMID 等）ではリンクを作らず "" を返す。
 * @param {object} paper - parsePaperInfoFromXML の論文オブジェクト（PMID, PMCID, DOI）
 * @return {{"PubMed URL": string, "PMC URL": string, "DOI URL": string}}
 */
function buildPaperUrls(paper) {
  const safePaper = paper || {};
  const pmid = safePaper.PMID ? String(safePaper.PMID).trim() : "";
  const pmcid = safePaper.PMCID ? String(safePaper.PMCID).trim() : "";
  const doi = safePaper.DOI ? String(safePaper.DOI).trim() : "";

  return {
    "PubMed URL": /^\d+$/.test(pmid)
      ? "https://pubmed.ncbi.nlm.nih.gov/" + pmid
      : "",
    "PMC URL": pmcid
      ? "https://pmc.ncbi.nlm.nih.gov/articles/" + pmcid
      : "",
    "DOI URL": doi ? "https://doi.org/" + doi : "",
  };
}

/**
 * PubMed の URL（https://pubmed.ncbi.nlm.nih.gov/12345678）から PMID を取り出す
 * @param {any} url - G列（PubMed URL）の値
 * @return {string} PMID。取り出せなければ ""
 */
function extractPmidFromUrl(url) {
  const m = String(url || "").match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/);
  return m ? m[1] : "";
}

/**
 * [ヘルパー] PMC URL から PMCID を取り出す
 * @param {any} url - H列（PMC URL）の値
 * @return {string} PMCID。取り出せなければ ""
 */
function extractPmcIdFromUrl(url) {
  const m = String(url || "").match(
    /(?:pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pmc)\/articles\/([^/?#\s]+)/i,
  );
  return m ? m[1] : "";
}

/**
 * [ヘルパー] DOI URL から DOI を取り出す
 * @param {any} url - I列（DOI URL）の値
 * @return {string} DOI。取り出せなければ ""
 */
function extractDoiFromUrl(url) {
  const m = String(url || "").match(/^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i);
  return m ? m[1].trim() : "";
}
