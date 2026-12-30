// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_gemini_catalog.js
 * 責務: Gemini モデルカタログ（選べるモデルと reasoning effort の一覧）の組み込み既定値・検査・読み込み・
 *   モデルと effort の解決（保存済み設定の解決を含む）・公開リポジトリとの同期（syncGeminiModelCatalog）
 * 依存: js_config.js の PROP_KEYS
 *       js_utils.js の getUtf8ByteLength() / fetchWithRetry() / ScriptCache の読み書き
 *
 * ★ モデル一覧は通常、ScriptProperties に保存されたリモートカタログから読み込む。
 *    リモートのカタログが使えないときは、このファイルの GEMINI_MODELS / GEMINI_DEFAULT_MODEL が
 *    既定値（最後の砦）として使われる。
 * ★ モデル別の冷却（GEMINI_COOLDOWN_*）は API 呼び出しの制御なので js_api_gemini.js が担う。
 */

/**
 * リモート Gemini モデルカタログの取得 URL（公開リポジトリの raw JSON URL）
 * 未設定・空文字のときはリモート取得をスキップし、組み込み既定値を使う。
 * @type {string}
 */
const GEMINI_CATALOG_URL =
  "https://raw.githubusercontent.com/Sierra117-KF/pubmeet-public/main/gemini-models.json";

/**
 * リモート Gemini モデルカタログの取得 URL を返す（テストでの差し替えポイント兼務）
 * @return {string}
 */
function getGeminiCatalogUrl() {
  return GEMINI_CATALOG_URL;
}

/**
 * サポートするリモートモデルカタログのスキーマバージョン
 * 一致しないバージョンのカタログは安全のため不採用とする。
 * @type {number}
 */
const GEMINI_CATALOG_SCHEMA_VERSION = 1;

/**
 * リモートモデルカタログの再取得間隔（ミリ秒: 6 時間）
 * @type {number}
 */
const GEMINI_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * リモートモデルカタログ本文の最大サイズ（UTF-8 バイト長）
 * ScriptProperties の 1 値上限（9 KB）に収めるためのガード。
 * @type {number}
 */
const GEMINI_CATALOG_MAX_BYTES = 8000;

/**
 * ScriptProperties に保存する { fetchedAt, catalog } JSON 全体の最大サイズ（UTF-8 バイト長）
 * ScriptProperties の 1 値上限（9 KB = 9,216 バイト）未満に確実に収めるためのガード。
 * @type {number}
 */
const GEMINI_CATALOG_STORAGE_MAX_BYTES = 8500;

/**
 * リモートモデルカタログ取得失敗時のクールダウン印に使う ScriptCache キー
 * @type {string}
 */
const GEMINI_CATALOG_FAIL_CACHE_KEY = "GEMINI_MODEL_CATALOG_FAIL";

/**
 * リモートモデルカタログ取得失敗時の再取得抑止時間（秒: 30 分）
 * @type {number}
 */
const GEMINI_CATALOG_FAIL_COOLDOWN_SEC = 30 * 60;

/**
 * モデルカタログで受け付ける最大モデル件数
 * @type {number}
 */
const GEMINI_CATALOG_MAX_MODELS = 20;

/**
 * モデル表示名（label）の最大文字数（trim 後）
 * @type {number}
 */
const GEMINI_CATALOG_MAX_LABEL_LENGTH = 60;

/**
 * モデル ID の許可パターン（先頭英小文字・数字、以降 1〜63 文字の英小文字・数字・ドット・ハイフン）
 * 連続ドット ".." は別途禁止する。
 * @type {RegExp}
 */
const GEMINI_CATALOG_ID_PATTERN = /^[a-z0-9][a-z0-9.\-]{1,63}$/;

/**
 * リモートカタログで受け付ける reasoning effort（thinkingLevel）の許可リスト
 * 思考量の少ない順に並べる。
 * minimal は Gemini Helium だけが対応し、Hydrogen / Flash 系では 400 エラーになるため、
 * モデルごとの thinkingLevels に入れるかどうかで対応を表す。
 * @type {string[]}
 */
const GEMINI_ALLOWED_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];

/**
 * reasoning effort（Gemini API の thinkingLevel）の表示ラベル
 * @type {Object<string, string>}
 */
const THINKING_LEVEL_LABELS = {
  minimal: "minimal（最小）",
  low: "low（低・高速）",
  medium: "medium（中）",
  high: "high（高）",
  xhigh: "xhigh（最高・低速）",
};

/**
 * 組み込みの Gemini モデル一覧（リモートのカタログが使えないときの既定値・最後の砦）
 * リモートカタログが未取得・破損している場合、この配列からカタログを組み立てます。
 *
 * - id:                  APIに渡すモデルID
 * - label:               UI表示名
 * - thinkingLevels:      対応している reasoning effort（thinkingLevel）の値
 * - defaultThinkingLevel: effort未指定・不正値時に使う値（APIのデフォルトに合わせる）
 *
 * @type {Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}
 */
const GEMINI_MODELS = [
  {
    id: "gemini-helium",
    label: "Gemini Helium",
    thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"], // 5 段階すべてに対応

    defaultThinkingLevel: "high",
  },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    thinkingLevels: ["low", "medium", "high", "xhigh"], // minimal は 400 エラー
    defaultThinkingLevel: "high",
  },
  {
    id: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    thinkingLevels: ["low", "medium", "high"], // minimal は 400 エラー
    defaultThinkingLevel: "medium",
  },
];

/**
 * リモートのカタログが使えないときの既定モデル ID
 * GEMINI_MODELS 配列内のいずれかの id と一致している必要があります。
 * @type {string}
 */
const GEMINI_DEFAULT_MODEL = "gemini-helium";

/**
 * 1 回の GAS 実行内で有効な Gemini モデルカタログをメモ化するキャッシュ
 * GAS のグローバル変数は実行ごとにリセットされる。
 * @type {{schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}|null}
 */
let activeGeminiCatalogCache = null;

/**
 * 組み込みの GEMINI_MODELS / GEMINI_DEFAULT_MODEL からカタログオブジェクトを生成する
 * @return {{schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}}
 */
function buildBuiltinGeminiCatalog() {
  return {
    schemaVersion: GEMINI_CATALOG_SCHEMA_VERSION,
    defaultModel: GEMINI_DEFAULT_MODEL,
    models: GEMINI_MODELS.map(function (m) {
      return {
        id: m.id,
        label: m.label,
        thinkingLevels: m.thinkingLevels.slice(),
        defaultThinkingLevel: m.defaultThinkingLevel,
      };
    }),
  };
}

/**
 * パース済みオブジェクトを Gemini モデルカタログとして検査・正規化する（純粋関数・例外を投げない）
 * 未知のフィールドは無視し、不正なモデル項目は個別に除外する。有効なモデルが 1 件も残らなければ不採用とする。
 *
 * @param {any} raw - JSON.parse 後のオブジェクト
 * @return {{ok: true, catalog: {schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}} | {ok: false, reason: string}}
 */
function validateGeminiModelCatalogObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "カタログのルートがオブジェクトではありません。" };
  }
  if (raw.schemaVersion !== GEMINI_CATALOG_SCHEMA_VERSION) {
    return {
      ok: false,
      reason:
        "未対応の schemaVersion です (" + String(raw.schemaVersion) + ")。",
    };
  }
  if (
    !Array.isArray(raw.models) ||
    raw.models.length < 1 ||
    raw.models.length > GEMINI_CATALOG_MAX_MODELS
  ) {
    return {
      ok: false,
      reason:
        "models は 1〜" +
        GEMINI_CATALOG_MAX_MODELS +
        " 件の配列である必要があります。",
    };
  }

  const validModels = [];
  // プロトタイプを持たない辞書にする（"constructor" などの ID が既出と誤判定されないため）
  const seenIds = Object.create(null);

  for (let i = 0; i < raw.models.length; i++) {
    const item = raw.models[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;

    // id: パターン一致・連続ドット禁止・重複先勝ち
    if (typeof item.id !== "string") continue;
    const id = item.id;
    if (
      !GEMINI_CATALOG_ID_PATTERN.test(id) ||
      id.indexOf("..") !== -1 ||
      seenIds[id]
    ) {
      continue;
    }

    // label: trim 後に 1〜60 文字
    if (typeof item.label !== "string") continue;
    const label = item.label.trim();
    if (label.length === 0 || label.length > GEMINI_CATALOG_MAX_LABEL_LENGTH) {
      continue;
    }

    // thinkingLevels: 許可リストに含まれる値のみ・重複先勝ち・1 件以上
    if (!Array.isArray(item.thinkingLevels)) continue;
    const levels = [];
    const seenLevels = Object.create(null);
    for (let j = 0; j < item.thinkingLevels.length; j++) {
      const lv = item.thinkingLevels[j];
      if (typeof lv !== "string") continue;
      if (
        GEMINI_ALLOWED_THINKING_LEVELS.indexOf(lv) === -1 ||
        seenLevels[lv]
      ) {
        continue;
      }
      seenLevels[lv] = true;
      levels.push(lv);
    }
    if (levels.length === 0) continue;

    // defaultThinkingLevel: thinkingLevels に含まれなければ先頭で補う
    const defaultThinkingLevel =
      typeof item.defaultThinkingLevel === "string" &&
      levels.indexOf(item.defaultThinkingLevel) !== -1
        ? item.defaultThinkingLevel
        : levels[0];

    seenIds[id] = true;
    validModels.push({
      id: id,
      label: label,
      thinkingLevels: levels,
      defaultThinkingLevel: defaultThinkingLevel,
    });
  }

  if (validModels.length === 0) {
    return { ok: false, reason: "有効なモデル定義が 1 件もありません。" };
  }

  // defaultModel: 検査後の models に含まれなければ先頭で補う
  const defaultModel =
    typeof raw.defaultModel === "string" && seenIds[raw.defaultModel] === true
      ? raw.defaultModel
      : validModels[0].id;

  return {
    ok: true,
    catalog: {
      schemaVersion: GEMINI_CATALOG_SCHEMA_VERSION,
      defaultModel: defaultModel,
      models: validModels,
    },
  };
}

/**
 * JSON 文字列から Gemini モデルカタログを解析・検査する（純粋関数・例外を投げない）
 * 本文は UTF-8 換算で GEMINI_CATALOG_MAX_BYTES（8,000 バイト）以下であることを検査する。
 *
 * @param {string} text - JSON 文字列
 * @return {{ok: true, catalog: {schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}} | {ok: false, reason: string}}
 */
function parseGeminiModelCatalog(text) {
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, reason: "カタログ JSON が空または文字列ではありません。" };
  }
  const byteLength = getUtf8ByteLength(text);
  if (byteLength > GEMINI_CATALOG_MAX_BYTES) {
    return {
      ok: false,
      reason:
        "カタログのサイズが上限を超えています (" +
        byteLength +
        " > " +
        GEMINI_CATALOG_MAX_BYTES +
        " bytes)。",
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      reason: "JSON の解析に失敗しました: " + (err && err.message ? err.message : String(err)),
    };
  }

  return validateGeminiModelCatalogObject(parsed);
}

/**
 * メモ化済みの有効 Gemini モデルカタログキャッシュを更新する（リモート同期時・テスト用）
 * 渡されたカタログが無効な場合はキャッシュをクリアして false を返す。
 *
 * @param {object} catalog - カタログオブジェクト
 * @return {boolean} 更新に成功したら true
 */
function setActiveGeminiCatalogCache(catalog) {
  const checked = validateGeminiModelCatalogObject(catalog);
  if (!checked.ok) {
    activeGeminiCatalogCache = null;
    return false;
  }
  activeGeminiCatalogCache = checked.catalog;
  return true;
}

/**
 * メモ化済みの有効 Gemini モデルカタログキャッシュをクリアする（テスト・再読込用）
 */
function resetGeminiCatalogCache() {
  activeGeminiCatalogCache = null;
}

/**
 * ScriptProperties に保存された GEMINI_MODEL_CATALOG（{ fetchedAt, catalog } JSON）を解析・再検査する（例外を投げない）
 *
 * @param {any} storedRaw - ScriptProperties から取得した生文字列
 * @return {{ok: true, fetchedAt: string, fetchedAtMs: number|null, catalog: {schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}} | {ok: false, reason: string}}
 */
function parseStoredGeminiCatalogEntry(storedRaw) {
  if (typeof storedRaw !== "string" || storedRaw.trim() === "") {
    return { ok: false, reason: "保存済みカタログが空です。" };
  }
  let wrapper = null;
  try {
    wrapper = JSON.parse(storedRaw);
  } catch (parseErr) {
    return {
      ok: false,
      reason:
        "保存済み Gemini モデルカタログの JSON 解析に失敗しました: " +
        (parseErr && parseErr.message ? parseErr.message : String(parseErr)),
    };
  }
  if (
    !wrapper ||
    typeof wrapper !== "object" ||
    Array.isArray(wrapper) ||
    !wrapper.catalog
  ) {
    return {
      ok: false,
      reason: "保存済み Gemini モデルカタログの形式が不正です。",
    };
  }
  const checked = validateGeminiModelCatalogObject(wrapper.catalog);
  if (!checked.ok) {
    return {
      ok: false,
      reason: "保存済み Gemini モデルカタログが無効です: " + checked.reason,
    };
  }

  let fetchedAt = "";
  let fetchedAtMs = null;
  if (typeof wrapper.fetchedAt === "string" && wrapper.fetchedAt.trim() !== "") {
    const parsedMs = Date.parse(wrapper.fetchedAt);
    if (!isNaN(parsedMs)) {
      fetchedAt = wrapper.fetchedAt;
      fetchedAtMs = parsedMs;
    }
  } else if (
    typeof wrapper.fetchedAt === "number" &&
    isFinite(wrapper.fetchedAt)
  ) {
    fetchedAt = new Date(wrapper.fetchedAt).toISOString();
    fetchedAtMs = wrapper.fetchedAt;
  }

  return {
    ok: true,
    fetchedAt: fetchedAt,
    fetchedAtMs: fetchedAtMs,
    catalog: checked.catalog,
  };
}

/**
 * 現在有効な Gemini モデルカタログを取得する
 * ScriptProperties の GEMINI_MODEL_CATALOG（{ fetchedAt, catalog } 形式）を読み込んで再検査し、
 * 未設定または破損している場合は組み込みの GEMINI_MODELS / GEMINI_DEFAULT_MODEL を返す。
 * 1 回の実行中はグローバル変数にメモ化して重複読み込みを避ける。
 *
 * @param {Object<string, string>} [cachedProps] - 取得済みスクリプトプロパティ（省略時は内部で取得）
 * @return {{schemaVersion: number, defaultModel: string, models: Array<{id: string, label: string, thinkingLevels: string[], defaultThinkingLevel: string}>}}
 */
function getActiveGeminiCatalog(cachedProps) {
  if (activeGeminiCatalogCache) {
    return activeGeminiCatalogCache;
  }

  let storedRaw = null;
  try {
    if (cachedProps && typeof cachedProps === "object") {
      storedRaw = cachedProps[PROP_KEYS.GEMINI_MODEL_CATALOG];
    } else if (
      typeof PropertiesService !== "undefined" &&
      PropertiesService &&
      typeof PropertiesService.getScriptProperties === "function"
    ) {
      storedRaw = PropertiesService.getScriptProperties().getProperty(
        PROP_KEYS.GEMINI_MODEL_CATALOG,
      );
    }
  } catch (err) {
    Logger.log(
      "GEMINI_MODEL_CATALOG の読み込みに失敗したため組み込み既定値を使用します: " +
        err,
    );
  }

  if (typeof storedRaw === "string" && storedRaw.trim() !== "") {
    const parsed = parseStoredGeminiCatalogEntry(storedRaw);
    if (parsed.ok) {
      activeGeminiCatalogCache = parsed.catalog;
      return activeGeminiCatalogCache;
    }
    Logger.log(parsed.reason + "（組み込み既定値を使用します）");
  }

  activeGeminiCatalogCache = buildBuiltinGeminiCatalog();
  return activeGeminiCatalogCache;
}

/**
 * モデルIDから有効なカタログ内の定義を取得する
 * @param {string} modelId - モデルID
 * @return {object|null} モデル定義。リストに無い場合は null
 */
function getGeminiModelConfig(modelId) {
  if (!modelId) return null;
  const id = String(modelId).trim();
  const models = getActiveGeminiCatalog().models;
  for (let i = 0; i < models.length; i++) {
    if (models[i].id === id) return models[i];
  }
  return null;
}

/**
 * モデルIDを検証し、カタログに無い（旧モデル等）場合はカタログのデフォルトモデルを返す
 * @param {string} modelId - モデルID
 * @return {string} 有効なモデルID
 */
function resolveGeminiModel(modelId) {
  const config = getGeminiModelConfig(modelId);
  if (config) return config.id;
  const defaultModel = getActiveGeminiCatalog().defaultModel;
  if (modelId) {
    Logger.log(
      "リストに無いモデルが指定されたためデフォルトに置換: " +
        modelId +
        " -> " +
        defaultModel,
    );
  }
  return defaultModel;
}

/**
 * 指定モデルで有効な thinkingLevel を返す（非対応・未指定ならモデルのデフォルト）
 * @param {string} modelId - モデルID（resolveGeminiModel済みであること）
 * @param {string} level - 指定された thinkingLevel
 * @return {string} 有効な thinkingLevel
 */
function resolveThinkingLevel(modelId, level) {
  const catalog = getActiveGeminiCatalog();
  const config =
    getGeminiModelConfig(modelId) ||
    getGeminiModelConfig(catalog.defaultModel) ||
    catalog.models[0];
  const normalized = level ? String(level).trim().toLowerCase() : "";
  if (config.thinkingLevels.indexOf(normalized) !== -1) return normalized;
  return config.defaultThinkingLevel;
}

/**
 * 取得済みスクリプトプロパティから、検索式生成・調整用のモデル設定を解決して返す
 * 未指定・カタログに無い旧モデル・非対応の effort は、有効なカタログの既定値に置き換える。
 * @param {Object<string, string>} props - 取得済みスクリプトプロパティ
 * @return {{ searchFormulaModel: string, searchFormulaEffort: string }}
 */
function resolveModelSettingsFromProps(props) {
  // 下の resolve* は引数なしでカタログを読むので、先に取得済みプロパティで初期化しておく
  // （省くと ScriptProperties を読み直し、渡したカタログが使われない。メモ化済みなら何もしない）
  getActiveGeminiCatalog(props);

  const searchModel = resolveGeminiModel(props[PROP_KEYS.SEARCH_MODEL]);
  return {
    searchFormulaModel: searchModel,
    searchFormulaEffort: resolveThinkingLevel(
      searchModel,
      props[PROP_KEYS.SEARCH_EFFORT],
    ),
  };
}

/**
 * [UI呼び出し用] 選択可能なGeminiモデルの一覧を返す
 * @param {Object<string, string>} [cachedProps] - 取得済みスクリプトプロパティ（省略時は内部で取得）
 * @return {Array<object>} モデル定義の配列（effortの表示ラベル付き）
 */
function getGeminiModels(cachedProps) {
  return getActiveGeminiCatalog(cachedProps).models.map(function (m) {
    return {
      id: m.id,
      label: m.label,
      defaultThinkingLevel: m.defaultThinkingLevel,
      thinkingLevels: m.thinkingLevels.map(function (lv) {
        return { value: lv, label: THINKING_LEVEL_LABELS[lv] || lv };
      }),
    };
  });
}

// ============================================================
// 公開リポジトリのモデルカタログとの同期
// ============================================================

/**
 * リモートモデルカタログ取得の失敗クールダウン中かを CacheService で確認する（例外を投げない）
 * @return {boolean} クールダウン中なら true
 */
function isGeminiCatalogFailCoolingDown() {
  return (
    readScriptCacheValue(
      GEMINI_CATALOG_FAIL_CACHE_KEY,
      "ModelCatalog 失敗クールダウン確認エラー",
    ) !== null
  );
}

/**
 * リモートモデルカタログ取得の失敗印を CacheService に 30 分だけ記録する（例外を投げない）
 */
function markGeminiCatalogFetchFailed() {
  writeScriptCacheValue(
    GEMINI_CATALOG_FAIL_CACHE_KEY,
    "1",
    GEMINI_CATALOG_FAIL_COOLDOWN_SEC,
    "ModelCatalog 失敗クールダウン記録エラー",
  );
}

/**
 * [UI呼び出し用] リモートの Gemini モデルカタログを同期し、最新の一覧と解決済み設定を返す
 *
 * - GEMINI_CATALOG_URL 未設定・TTL（6 時間）内・失敗クールダウン（30 分）中は通信しない
 * - 取得・検査・保存に失敗しても例外を投げず、保存済みカタログ（無ければ組み込み既定値）を返す
 * - 失敗時は fetchedAt を更新せず、CacheService に 30 分のクールダウン印のみ記録する
 *
 * @return {{
 *   success: true,
 *   data: {
 *     models: Array<object>,
 *     defaultModel: string,
 *     settings: { searchFormulaModel: string, searchFormulaEffort: string },
 *     replacedFrom: string,
 *     changed: boolean,
 *     source: string
 *   }
 * }}
 */
function syncGeminiModelCatalog() {
  let props = {};
  let storedEntry = null;
  let currentCatalog = buildBuiltinGeminiCatalog();
  let currentSource = "builtin";

  const buildSyncResponse = function (catalog, changed, source) {
    setActiveGeminiCatalogCache(catalog);
    const resolvedSettings = resolveModelSettingsFromProps(props);
    const savedModelId =
      props && props[PROP_KEYS.SEARCH_MODEL]
        ? String(props[PROP_KEYS.SEARCH_MODEL]).trim()
        : "";
    const modelExists =
      savedModelId !== "" && Boolean(getGeminiModelConfig(savedModelId));
    // 「今回の更新で消えた」場合だけ通知対象にする。同期前のカタログにも無かった保存値は、
    // 起動時の設定の解決で既定モデルへ置き換えて表示済みのため、改めて通知しない。
    const existedBefore =
      savedModelId !== "" &&
      currentCatalog.models.some(function (m) {
        return m.id === savedModelId;
      });
    const replacedFrom =
      changed && existedBefore && !modelExists ? savedModelId : "";
    return {
      success: true,
      data: {
        models: getGeminiModels(),
        defaultModel: catalog.defaultModel,
        settings: resolvedSettings,
        replacedFrom: replacedFrom,
        changed: Boolean(changed),
        source: source,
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
      Logger.log("ModelCatalog 同期用のプロパティ読み込みに失敗: " + propErr);
    }

    const storedRaw = props[PROP_KEYS.GEMINI_MODEL_CATALOG];
    if (typeof storedRaw === "string" && storedRaw.trim() !== "") {
      const parsedStored = parseStoredGeminiCatalogEntry(storedRaw);
      if (parsedStored.ok) {
        storedEntry = parsedStored;
        currentCatalog = parsedStored.catalog;
        currentSource = "cache";
      } else {
        Logger.log(
          "保存済み Gemini モデルカタログが無効のため組み込み既定値を基準に同期します: " +
            parsedStored.reason,
        );
      }
    }

    const catalogUrl = String(getGeminiCatalogUrl() || "").trim();
    if (!catalogUrl) {
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    const nowMs = Date.now();
    if (storedEntry && storedEntry.fetchedAtMs !== null) {
      const elapsedMs = nowMs - storedEntry.fetchedAtMs;
      if (elapsedMs >= 0 && elapsedMs < GEMINI_CATALOG_TTL_MS) {
        return buildSyncResponse(currentCatalog, false, currentSource);
      }
    }

    if (isGeminiCatalogFailCoolingDown()) {
      Logger.log("ModelCatalog 同期スキップ: 失敗クールダウン中");
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    let response = null;
    try {
      response = fetchWithRetry(
        catalogUrl,
        { method: "get", muteHttpExceptions: true },
        "ModelCatalog",
        2,
      );
    } catch (fetchErr) {
      Logger.log("ModelCatalog 取得通信エラー: " + fetchErr);
      markGeminiCatalogFetchFailed();
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    const statusCode =
      response && typeof response.getResponseCode === "function"
        ? response.getResponseCode()
        : 0;
    if (statusCode !== 200) {
      Logger.log("ModelCatalog 取得エラー (HTTP " + statusCode + ")");
      markGeminiCatalogFetchFailed();
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    const bodyText =
      typeof response.getContentText === "function"
        ? response.getContentText()
        : "";
    const parsedRemote = parseGeminiModelCatalog(bodyText);
    if (!parsedRemote.ok) {
      Logger.log("ModelCatalog 検査失敗: " + parsedRemote.reason);
      markGeminiCatalogFetchFailed();
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    const newCatalog = parsedRemote.catalog;
    const payloadToSave = JSON.stringify({
      fetchedAt: new Date(nowMs).toISOString(),
      catalog: newCatalog,
    });
    const payloadBytes = getUtf8ByteLength(payloadToSave);
    if (payloadBytes > GEMINI_CATALOG_STORAGE_MAX_BYTES) {
      Logger.log(
        "ModelCatalog 保存サイズ超過のため不採用 (" +
          payloadBytes +
          " > " +
          GEMINI_CATALOG_STORAGE_MAX_BYTES +
          " bytes)",
      );
      markGeminiCatalogFetchFailed();
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    try {
      PropertiesService.getScriptProperties().setProperty(
        PROP_KEYS.GEMINI_MODEL_CATALOG,
        payloadToSave,
      );
      props[PROP_KEYS.GEMINI_MODEL_CATALOG] = payloadToSave;
    } catch (saveErr) {
      Logger.log("ModelCatalog の ScriptProperties 保存に失敗: " + saveErr);
      markGeminiCatalogFetchFailed();
      return buildSyncResponse(currentCatalog, false, currentSource);
    }

    const changed =
      JSON.stringify(newCatalog) !== JSON.stringify(currentCatalog);
    Logger.log(
      "ModelCatalog 同期成功 (HTTP 200, changed=" +
        changed +
        ", models=" +
        newCatalog.models.length +
        ", default=" +
        newCatalog.defaultModel +
        ")",
    );
    return buildSyncResponse(newCatalog, changed, "remote");
  } catch (err) {
    Logger.log("syncGeminiModelCatalogで予期せぬエラー: " + err);
    return buildSyncResponse(currentCatalog, false, currentSource);
  }
}
