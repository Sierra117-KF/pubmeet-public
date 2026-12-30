// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_settings.js
 * 責務: API キー・モデル設定・システムステータス・起動時データ（getInitialAppState）・
 *   NCBI 共通ヘルパー（getNcbiApiKey_ / buildNcbiFailureMessage）
 * 依存: js_config.js, js_api_ncbi.js（直近 HTTP コード）,
 *   js_api_gemini.js（モデル冷却印の消去）, js_gemini_catalog.js（モデルと effort の解決）,
 *   js_app_version.js（APP_VERSION）, js_prompts.js（チャット AI 用の指示文）,
 *   js_db.js（DB シート一覧）, js_search_output.js（PubMed_Output 件数）
 */

/**
 * API キーの設定有無（真偽値のみ）を返す。キー本体や一部文字列は絶対に返さない。
 * @param {Object<string, string>} [cachedProps] - 取得済みスクリプトプロパティ（省略時は内部で取得）
 * @return {{gemini: boolean, ncbi: boolean}}
 */
function getApiKeyStatus(cachedProps) {
  try {
    const props =
      cachedProps && typeof cachedProps === "object"
        ? cachedProps
        : PropertiesService.getScriptProperties().getProperties();
    const geminiVal = props[PROP_KEYS.GEMINI_API_KEY];
    const ncbiVal = props[PROP_KEYS.NCBI_API_KEY];
    return {
      gemini: Boolean(geminiVal && String(geminiVal).trim() !== ""),
      ncbi: Boolean(ncbiVal && String(ncbiVal).trim() !== ""),
    };
  } catch (err) {
    Logger.log("getApiKeyStatusでエラー: " + err);
    return { gemini: false, ncbi: false };
  }
}

/**
 * [UI呼び出し用] APIキーをスクリプトプロパティに保存する関数
 * Gemini API キーを保存したときは、前のキーで付いたモデルの冷却印（日次上限など）も消す。
 * @param {object} params - UIからのパラメータ
 * @param {string} params.geminiApiKey - 保存するGemini APIキー
 * @param {string} params.ncbiApiKey - 保存するNCBI APIキー
 * @return {object} 処理結果 { success: boolean, data?: { apiKeyStatus: { gemini: boolean, ncbi: boolean } }, message?: string }
 */
function updateApiKeys(params) {
  const safeParams = params || {};
  const geminiKey = safeParams.geminiApiKey
    ? String(safeParams.geminiApiKey).trim()
    : "";
  const ncbiKey = safeParams.ncbiApiKey
    ? String(safeParams.ncbiApiKey).trim()
    : "";

  if (geminiKey === "" && ncbiKey === "") {
    return { success: false, message: "保存するAPIキーが入力されていません。" };
  }

  try {
    const scriptProperties = PropertiesService.getScriptProperties();
    const toSave = {};
    const updatedKeys = [];

    if (geminiKey !== "") {
      toSave[PROP_KEYS.GEMINI_API_KEY] = geminiKey;
      updatedKeys.push("Gemini");
    }
    if (ncbiKey !== "") {
      toSave[PROP_KEYS.NCBI_API_KEY] = ncbiKey;
      updatedKeys.push("NCBI");
    }

    // 1 回の setProperties でまとめて保存する（書き込み往復削減）
    scriptProperties.setProperties(toSave);
    Logger.log("API Keys updated: " + updatedKeys.join(", "));
    if (geminiKey !== "") {
      clearGeminiModelCooldowns();
    }
    const apiKeyStatus = getApiKeyStatus(scriptProperties.getProperties());

    return {
      success: true,
      data: { apiKeyStatus: apiKeyStatus },
      message: updatedKeys.join(" と ") + " のAPIキーを保存しました。",
    };
  } catch (err) {
    Logger.log("updateApiKeysでエラー: " + err);
    return {
      success: false,
      message: "APIキー保存中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [UI呼び出し用] 保存済みの API キーを 1 つ削除し、キー無しの状態に戻す
 * 誤ったキーや失効したキーが残っていると、キー無しなら動く NCBI の検索まで失敗し続けるため。
 * Gemini API キーを削除したときは、保存時と同じくモデルの冷却印も消す。
 * @param {object} params - UIからのパラメータ
 * @param {string} params.target - 削除するキー（"gemini" または "ncbi"）
 * @return {object} 処理結果 { success: boolean, data?: { apiKeyStatus: { gemini: boolean, ncbi: boolean } }, message?: string }
 */
function deleteApiKey(params) {
  const target = params && params.target ? String(params.target) : "";
  let propKey = "";
  let label = "";
  if (target === "gemini") {
    propKey = PROP_KEYS.GEMINI_API_KEY;
    label = "Gemini";
  } else if (target === "ncbi") {
    propKey = PROP_KEYS.NCBI_API_KEY;
    label = "NCBI";
  } else {
    return { success: false, message: "削除するAPIキーの指定が正しくありません。" };
  }

  try {
    const scriptProperties = PropertiesService.getScriptProperties();
    scriptProperties.deleteProperty(propKey);
    Logger.log("API Key deleted: " + label);
    if (target === "gemini") {
      clearGeminiModelCooldowns();
    }
    return {
      success: true,
      data: { apiKeyStatus: getApiKeyStatus(scriptProperties.getProperties()) },
      message: label + " のAPIキーを削除しました。",
    };
  } catch (err) {
    Logger.log("deleteApiKeyでエラー: " + err);
    return {
      success: false,
      message: "APIキー削除中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [UI呼び出し用] Geminiモデル設定（検索式生成・調整用のモデル・reasoning effort）をスクリプトプロパティに保存する
 * @param {object} params - UIからのパラメータ
 * @param {string} params.searchFormulaModel - 検索式生成・調整用モデル名
 * @param {string} params.searchFormulaEffort - 検索式生成・調整用 reasoning effort（thinkingLevel）
 * @return {object} 処理結果 { success: boolean, message?: string }
 */
function saveModelSettings(params) {
  const safeParams = params || {};
  const searchConfig = getGeminiModelConfig(safeParams.searchFormulaModel);

  if (!searchConfig) {
    return {
      success: false,
      message: "選択可能なモデル一覧に無いモデルが指定されています。",
    };
  }

  const searchEffort = resolveThinkingLevel(
    searchConfig.id,
    safeParams.searchFormulaEffort,
  );

  try {
    const scriptProperties = PropertiesService.getScriptProperties();
    const propsToSave = {};
    propsToSave[PROP_KEYS.SEARCH_MODEL] = searchConfig.id;
    propsToSave[PROP_KEYS.SEARCH_EFFORT] = searchEffort;
    scriptProperties.setProperties(propsToSave);

    Logger.log(
      "モデル設定保存完了: SEARCH=" + searchConfig.id + "/" + searchEffort,
    );
    return { success: true, message: "モデル設定を保存しました。" };
  } catch (err) {
    Logger.log("saveModelSettingsでエラー: " + err);
    return {
      success: false,
      message: "モデル設定の保存中にエラーが発生しました: " + err.message,
    };
  }
}

/**
 * [UI呼び出し用] 保存されているGeminiモデル設定を読み込む
 * 旧モデル（リストに無いモデル）が保存されている場合はデフォルトに置き換えて返す。
 * @param {Object<string, string>} [cachedProps] - 取得済みスクリプトプロパティ（省略時は内部で取得）
 * @return {object} { searchFormulaModel, searchFormulaEffort }
 */
function loadSettings(cachedProps) {
  try {
    const settings =
      cachedProps && typeof cachedProps === "object"
        ? cachedProps
        : PropertiesService.getScriptProperties().getProperties();

    const loadedSettings = resolveModelSettingsFromProps(settings);
    Logger.log("読み込んだ設定: " + JSON.stringify(loadedSettings));
    return loadedSettings;
  } catch (err) {
    Logger.log("loadSettingsでエラー: " + err);
    const fallbackModel = getActiveGeminiCatalog().defaultModel;
    const fallbackEffort = resolveThinkingLevel(fallbackModel, "");
    return {
      searchFormulaModel: fallbackModel,
      searchFormulaEffort: fallbackEffort,
    };
  }
}

/**
 * [UI呼び出し用] 現在のシステムステータスを取得する
 * @param {Object<string, string>} [cachedProps] - 取得済みスクリプトプロパティ（省略時は内部で取得）
 * @return {object} 処理結果 { success: boolean, data?: { status: string, type: string, apiKeyStatus: { gemini: boolean, ncbi: boolean } }, message?: string }
 */
function getSystemStatus(cachedProps) {
  try {
    let statusMessage = "システムの準備ができました。";
    const statusType = "info";

    const props =
      cachedProps && typeof cachedProps === "object"
        ? cachedProps
        : PropertiesService.getScriptProperties().getProperties();
    const apiKeyStatus = getApiKeyStatus(props);

    // どちらのキーも無くても使えるので警告（"warning"）にはせず、Gemini だけ代わりの方法を案内する
    // （NCBI はキー無しでも IP ごとに毎秒 3 件まで受け付ける）
    if (!apiKeyStatus.gemini) {
      statusMessage =
        "Gemini APIキーが未設定です。「チャットAIで作成」を使うと、キーなしでも検索できます。";
    }

    return {
      success: true,
      data: {
        status: statusMessage,
        type: statusType,
        apiKeyStatus: apiKeyStatus,
      },
    };
  } catch (err) {
    Logger.log("getSystemStatusでエラー: " + err);
    return {
      success: false,
      message: "ステータスの取得中にエラーが発生しました。",
    };
  }
}

/**
 * 画面の初期表示に必要なデータをまとめて返す（doGet がテンプレートに埋め込む）
 * 起動時に google.script.run を何度も往復させないためのもの。
 * 各関数は内部でエラーを処理して既定値や { success: false } を返すので、ここでは例外を投げない。
 * @return {object} { models, settings, sheetNames, status, cachedOutputCount, apiKeyStatus, placeholders, appVersion, limits, externalFormula }
 *   sheetNames / status は getDatabaseSheetNames() / getSystemStatus() の戻り値そのまま
 *   limits は { maxSearchResults, maxDbPapers, dbLoadChunkSize }（js_config.js の定数。画面が上限を知る唯一の手段）
 *   externalFormula は { promptPrefix, modelLabel, maxChars }（チャット AI 用の指示文・外部入力の印・中核検索式の上限）
 */
function getInitialAppState() {
  // PropertiesService は 1 回だけ読み込んで getGeminiModels / loadSettings / getSystemStatus / getApiKeyStatus で共有する
  let props = null;
  try {
    props = PropertiesService.getScriptProperties().getProperties();
  } catch (err) {
    Logger.log("初期データ用のプロパティ読み込みに失敗: " + err);
  }
  const status = getSystemStatus(props);
  const apiKeyStatus =
    status && status.success && status.data && status.data.apiKeyStatus
      ? status.data.apiKeyStatus
      : getApiKeyStatus(props);
  return {
    models: getGeminiModels(props),
    settings: loadSettings(props),
    sheetNames: getDatabaseSheetNames(),
    status: status,
    cachedOutputCount: getPubMedOutputCount(),
    apiKeyStatus: apiKeyStatus,
    placeholders: PLACEHOLDER_VALUES,
    appVersion: APP_VERSION,
    limits: {
      maxSearchResults: PUBMED_MAX_RESULTS,
      maxDbPapers: DB_MAX_PAPERS,
      dbLoadChunkSize: DB_LOAD_CHUNK_SIZE,
    },
    externalFormula: {
      promptPrefix: buildChatFormulaPromptPrefix(),
      modelLabel: EXTERNAL_FORMULA_MODEL_LABEL,
      maxChars: CORE_FORMULA_MAX_CHARS,
    },
  };
}

// ============================================================
// NCBI API キー（UI から呼ばれる関数の共通ヘルパー。js_search_* と js_db_enrichment.js が使う）
// ============================================================

/**
 * [ヘルパー] NCBI API キーを ScriptProperties から取得する（任意。未設定・読み込み失敗なら空文字）
 *
 * NCBI はキー無しでも受け付ける（IP アドレスごとに毎秒 3 件まで）。キーがあるときだけ
 * API 層（applyNcbiApiKeyParam）が api_key を付けるので、ここでは未設定をエラーにしない。
 * キー本体を返すので、画面（google.script.run）から呼べないよう名前の末尾に _ を付けている（外さない）。
 * @return {string}
 */
function getNcbiApiKey_() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(
      PROP_KEYS.NCBI_API_KEY,
    );
    return raw ? String(raw).trim() : "";
  } catch (err) {
    Logger.log("NCBI APIキーの読み込みに失敗（キー無しで続行）: " + err);
    return "";
  }
}

/**
 * [ヘルパー] NCBI 呼び出しが失敗したときの message に、HTTP 429（アクセス過多）の案内を足す
 *
 * API 層は失敗を null で返すため、直近の HTTP コードは getLastNcbiErrorHttpCode() で見る。
 * キー無しの件数は GAS の共有 IP ごとに数えられ、ほかの Apps Script の呼び出しと合算されることがある。
 * 利用者には防げないので、キー無しのときはキーの設定を案内する。
 * @param {string} baseMessage - 429 以外でもそのまま使う基本の文
 * @param {string} ncbiApiKey - 送ったキー（空文字ならキー無し）
 * @return {string}
 */
function buildNcbiFailureMessage(baseMessage, ncbiApiKey) {
  if (getLastNcbiErrorHttpCode() !== 429) return baseMessage;
  if (ncbiApiKey) {
    return (
      baseMessage +
      " NCBI へのアクセスが一時的に上限を超えました（HTTP 429）。少し時間をおいて再度お試しください。"
    );
  }
  return (
    baseMessage +
    " NCBI へのアクセスが上限を超えました（HTTP 429）。NCBI API キーを設定しない場合、利用上限は Google のサーバーを共有する他の利用者と合算されることがあります。「システム設定」ページで NCBI API キーを設定すると安定します。"
  );
}
