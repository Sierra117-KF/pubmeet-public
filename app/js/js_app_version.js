// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_app_version.js
 * 責務: アプリのバージョン番号（APP_VERSION）と、公開バージョン情報の検査・同期（syncAppVersionInfo）
 * 依存: js_config.js の PROP_KEYS
 *       js_utils.js の getUtf8ByteLength() / fetchWithRetry() / ScriptCache の読み書き
 */

// ============================================================
// アプリのバージョンと更新通知
// 配布したコピーにはコードの修正が自動で届かないため、公開リポジトリのバージョン情報と
// APP_VERSION を比べ、新しいバージョンがあれば画面で再コピーを案内する（コードは書き換えない）。
// ============================================================

/**
 * このコードのバージョン番号（MAJOR.MINOR.PATCH）
 * 配布版を更新するときに上げ、公開リポジトリの pubmeet-version.json の latestVersion も同じ値にする。
 * @type {string}
 */
const APP_VERSION = "1.0.0";

/**
 * 公開バージョン情報の取得 URL（公開リポジトリの raw JSON URL）
 * 未設定・空文字のときは取得をスキップする（更新通知を出さない）。
 * @type {string}
 */
const APP_VERSION_INFO_URL =
  "https://raw.githubusercontent.com/Sierra117-KF/pubmeet-public/main/pubmeet-version.json";

/**
 * 公開バージョン情報の取得 URL を返す（テストでの差し替えポイント兼務）
 * @return {string}
 */
function getAppVersionInfoUrl() {
  return APP_VERSION_INFO_URL;
}

/** サポートするバージョン情報のスキーマバージョン。一致しないバージョン情報は不採用とする */
const APP_VERSION_INFO_SCHEMA_VERSION = 1;

/** バージョン情報の再取得間隔（ミリ秒: 6 時間。モデルカタログと同じ） */
const APP_VERSION_INFO_TTL_MS = 6 * 60 * 60 * 1000;

/** バージョン情報の本文の最大サイズ（UTF-8 バイト長。ScriptProperties の 1 値上限 9 KB に収める） */
const APP_VERSION_INFO_MAX_BYTES = 4000;

/** バージョン情報の取得失敗時のクールダウン印に使う ScriptCache キー */
const APP_VERSION_INFO_FAIL_CACHE_KEY = "APP_VERSION_INFO_FAIL";

/** バージョン情報の取得失敗時の再取得抑止時間（秒: 30 分） */
const APP_VERSION_INFO_FAIL_COOLDOWN_SEC = 30 * 60;

/** 変更点（notes）の最大件数 */
const APP_VERSION_INFO_MAX_NOTES = 10;

/** 変更点（notes）1 件あたりの最大文字数 */
const APP_VERSION_INFO_MAX_NOTE_LENGTH = 200;

/** 配布版 URL の最大文字数 */
const APP_VERSION_INFO_MAX_URL_LENGTH = 500;

/**
 * 配布版 URL として受け付ける形式（Google スプレッドシートの URL だけ）
 * バージョン情報を書き換えられても、利用者を無関係なサイトへ案内しないため。
 * docs.google.com には別サイトへ転送する URL もあるので、ホスト名だけでなくパスも限定する。
 */
const APP_DISTRIBUTION_URL_PATTERN =
  /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+(?:\/(?:copy|edit|view|template\/preview)?)?(?:[?#][^\s"'<>]*)?$/;

/** バージョン番号の形式（MAJOR.MINOR.PATCH、各 1〜4 桁） */
const APP_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/**
 * バージョン番号（MAJOR.MINOR.PATCH）を比べる（純粋関数）
 * 形式が不正な値は比べられないので 0（同じ扱い）を返す。通知を誤って出さないため。
 * @param {string} a
 * @param {string} b
 * @return {number} a が新しければ 1、古ければ -1、同じか比べられなければ 0
 */
function compareAppVersions(a, b) {
  const sa = String(a === undefined || a === null ? "" : a).trim();
  const sb = String(b === undefined || b === null ? "" : b).trim();
  if (!APP_VERSION_PATTERN.test(sa) || !APP_VERSION_PATTERN.test(sb)) return 0;
  const pa = sa.split(".").map(Number);
  const pb = sb.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/**
 * バージョン情報オブジェクトを検査し、表示に使う形へ正規化する（純粋関数・例外を投げない）
 *
 * 形式: { schemaVersion: 1, latestVersion: "1.1.0", releasedAt?: "YYYY-MM-DD",
 *         notes?: string | string[], distributionUrl?: "https://docs.google.com/spreadsheets/d/..." }
 * - latestVersion は必須。releasedAt は形式が不正なら空にする。
 * - notes は配列に揃え、空要素を除き、件数と長さを切り詰める。
 * - distributionUrl は Google スプレッドシートの URL だけを受け付け、それ以外は空にする（画面でリンクにするため）。
 *
 * @param {any} raw
 * @return {{ok: true, info: {schemaVersion: number, latestVersion: string, releasedAt: string, notes: string[], distributionUrl: string}} | {ok: false, reason: string}}
 */
function validateAppVersionInfoObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "バージョン情報がオブジェクトではありません。" };
  }
  if (raw.schemaVersion !== APP_VERSION_INFO_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "未対応の schemaVersion です: " + String(raw.schemaVersion),
    };
  }
  const latestVersion =
    typeof raw.latestVersion === "string" ? raw.latestVersion.trim() : "";
  if (!APP_VERSION_PATTERN.test(latestVersion)) {
    return { ok: false, reason: "latestVersion の形式が不正です。" };
  }
  const releasedAtRaw =
    typeof raw.releasedAt === "string" ? raw.releasedAt.trim() : "";
  const releasedAt = /^\d{4}-\d{2}-\d{2}$/.test(releasedAtRaw)
    ? releasedAtRaw
    : "";

  let notesSrc = [];
  if (Array.isArray(raw.notes)) {
    notesSrc = raw.notes;
  } else if (typeof raw.notes === "string") {
    notesSrc = [raw.notes];
  }
  const notes = notesSrc
    .filter(function (n) {
      return typeof n === "string" && n.trim() !== "";
    })
    .slice(0, APP_VERSION_INFO_MAX_NOTES)
    .map(function (n) {
      return n.trim().slice(0, APP_VERSION_INFO_MAX_NOTE_LENGTH);
    });

  const urlRaw =
    typeof raw.distributionUrl === "string" ? raw.distributionUrl.trim() : "";
  const distributionUrl =
    APP_DISTRIBUTION_URL_PATTERN.test(urlRaw) &&
    urlRaw.length <= APP_VERSION_INFO_MAX_URL_LENGTH
      ? urlRaw
      : "";

  return {
    ok: true,
    info: {
      schemaVersion: APP_VERSION_INFO_SCHEMA_VERSION,
      latestVersion: latestVersion,
      releasedAt: releasedAt,
      notes: notes,
      distributionUrl: distributionUrl,
    },
  };
}

/**
 * JSON 文字列からバージョン情報を解析・検査する（純粋関数・例外を投げない）
 * 本文は UTF-8 換算で APP_VERSION_INFO_MAX_BYTES 以下であることを検査する。
 * @param {string} text
 * @return {{ok: true, info: object} | {ok: false, reason: string}}
 */
function parseAppVersionInfo(text) {
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, reason: "バージョン情報 JSON が空または文字列ではありません。" };
  }
  const byteLength = getUtf8ByteLength(text);
  if (byteLength > APP_VERSION_INFO_MAX_BYTES) {
    return {
      ok: false,
      reason:
        "バージョン情報のサイズが上限を超えています (" +
        byteLength +
        " > " +
        APP_VERSION_INFO_MAX_BYTES +
        " bytes)。",
    };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      reason:
        "JSON の解析に失敗しました: " +
        (err && err.message ? err.message : String(err)),
    };
  }
  return validateAppVersionInfoObject(parsed);
}

/**
 * ScriptProperties に保存した APP_VERSION_INFO（{ fetchedAt, info } JSON）を解析・再検査する（例外を投げない）
 * @param {any} storedRaw
 * @return {{ok: true, fetchedAtMs: number|null, info: object} | {ok: false, reason: string}}
 */
function parseStoredAppVersionInfoEntry(storedRaw) {
  if (typeof storedRaw !== "string" || storedRaw.trim() === "") {
    return { ok: false, reason: "保存済みのバージョン情報がありません。" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(storedRaw);
  } catch (err) {
    return { ok: false, reason: "保存済みのバージョン情報の JSON が壊れています。" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "保存済みのバージョン情報の形式が不正です。" };
  }
  const checked = validateAppVersionInfoObject(parsed.info);
  if (!checked.ok) return checked;
  const fetchedAtMs =
    typeof parsed.fetchedAt === "string" ? Date.parse(parsed.fetchedAt) : NaN;
  return {
    ok: true,
    fetchedAtMs: isNaN(fetchedAtMs) ? null : fetchedAtMs,
    info: checked.info,
  };
}

/**
 * [UI呼び出し用] 公開リポジトリのバージョン情報を同期し、新しいバージョンがあるかを返す
 *
 * 配布したコピーにはコードの修正が自動で届かないので、新しいバージョンがあれば画面で再コピーを案内する
 * （サイドメニュー「バージョン情報」のバッジとページ。再コピーするまで毎回出す）。
 * 取得の仕組みは syncGeminiModelCatalog と同じ:
 * - APP_VERSION_INFO_URL 未設定・TTL（6 時間）内・失敗クールダウン（30 分）中は通信しない
 * - params.force === true（「今すぐ確認」ボタン）のときは TTL と失敗クールダウンを無視して再取得する
 * - 取得・検査に失敗しても例外を投げず、保存済みのバージョン情報（無ければ「情報なし」）で答える
 *
 * @param {object} [params]
 * @param {boolean} [params.force=false] - true のとき TTL と失敗クールダウンを無視して即時取得する
 * @return {{
 *   success: true,
 *   data: {
 *     currentVersion: string,
 *     latestVersion: string,
 *     updateAvailable: boolean,
 *     releasedAt: string,
 *     notes: string[],
 *     distributionUrl: string,
 *     source: string,
 *     fetchFailed: boolean
 *   }
 * }} source は "remote"（今回取得）/ "cache"（保存済み）/ "none"（情報なし）
 */
function syncAppVersionInfo(params) {
  const force = Boolean(params && params.force === true);
  let props = {};
  let info = null;
  let source = "none";
  let fetchFailed = false;

  const respond = function () {
    const latestVersion = info ? info.latestVersion : "";
    return {
      success: true,
      data: {
        currentVersion: APP_VERSION,
        latestVersion: latestVersion,
        updateAvailable:
          Boolean(info) && compareAppVersions(latestVersion, APP_VERSION) > 0,
        releasedAt: info ? info.releasedAt : "",
        notes: info ? info.notes.slice() : [],
        distributionUrl: info ? info.distributionUrl : "",
        source: source,
        fetchFailed: fetchFailed,
      },
    };
  };

  try {
    try {
      const loadedProps = PropertiesService.getScriptProperties().getProperties();
      if (loadedProps && typeof loadedProps === "object") {
        props = Object.assign({}, loadedProps);
      }
    } catch (propErr) {
      Logger.log("VersionInfo 同期用のプロパティ読み込みに失敗: " + propErr);
    }

    let storedFetchedAtMs = null;
    const storedRaw = props[PROP_KEYS.APP_VERSION_INFO];
    if (typeof storedRaw === "string" && storedRaw.trim() !== "") {
      const parsedStored = parseStoredAppVersionInfoEntry(storedRaw);
      if (parsedStored.ok) {
        info = parsedStored.info;
        source = "cache";
        storedFetchedAtMs = parsedStored.fetchedAtMs;
      } else {
        Logger.log("保存済みのバージョン情報が無効のため無視します: " + parsedStored.reason);
      }
    }

    const infoUrl = String(getAppVersionInfoUrl() || "").trim();
    if (!infoUrl) return respond();

    const nowMs = Date.now();
    if (!force && storedFetchedAtMs !== null) {
      const elapsedMs = nowMs - storedFetchedAtMs;
      if (elapsedMs >= 0 && elapsedMs < APP_VERSION_INFO_TTL_MS) {
        return respond();
      }
    }

    if (
      !force &&
      readScriptCacheValue(
        APP_VERSION_INFO_FAIL_CACHE_KEY,
        "VersionInfo 失敗クールダウン確認エラー",
      ) !== null
    ) {
      Logger.log("VersionInfo 同期スキップ: 失敗クールダウン中");
      return respond();
    }
    const markFailed = function () {
      writeScriptCacheValue(
        APP_VERSION_INFO_FAIL_CACHE_KEY,
        "1",
        APP_VERSION_INFO_FAIL_COOLDOWN_SEC,
        "VersionInfo 失敗クールダウン記録エラー",
      );
    };

    let response = null;
    try {
      response = fetchWithRetry(
        infoUrl,
        { method: "get", muteHttpExceptions: true },
        "VersionInfo",
        2,
      );
    } catch (fetchErr) {
      Logger.log("VersionInfo 取得通信エラー: " + fetchErr);
      fetchFailed = true;
      markFailed();
      return respond();
    }

    const statusCode =
      response && typeof response.getResponseCode === "function"
        ? response.getResponseCode()
        : 0;
    if (statusCode !== 200) {
      Logger.log("VersionInfo 取得エラー (HTTP " + statusCode + ")");
      fetchFailed = true;
      markFailed();
      return respond();
    }

    const bodyText =
      typeof response.getContentText === "function"
        ? response.getContentText()
        : "";
    const parsedRemote = parseAppVersionInfo(bodyText);
    if (!parsedRemote.ok) {
      Logger.log("VersionInfo 検査失敗: " + parsedRemote.reason);
      fetchFailed = true;
      markFailed();
      return respond();
    }

    info = parsedRemote.info;
    source = "remote";
    removeScriptCacheValues(
      [APP_VERSION_INFO_FAIL_CACHE_KEY],
      "VersionInfo 失敗クールダウン解除エラー",
    );
    try {
      PropertiesService.getScriptProperties().setProperty(
        PROP_KEYS.APP_VERSION_INFO,
        JSON.stringify({ fetchedAt: new Date(nowMs).toISOString(), info: info }),
      );
    } catch (saveErr) {
      // 今回の応答には取得したバージョン情報を使い、再取得の連打だけを抑える
      Logger.log("VersionInfo の ScriptProperties 保存に失敗: " + saveErr);
      markFailed();
    }
    Logger.log(
      "VersionInfo 同期成功 (latest=" +
        info.latestVersion +
        ", current=" +
        APP_VERSION +
        ", force=" +
        force +
        ")",
    );
    return respond();
  } catch (err) {
    Logger.log("syncAppVersionInfoで予期せぬエラー: " + err);
    return respond();
  }
}
