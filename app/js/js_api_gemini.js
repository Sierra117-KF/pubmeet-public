// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_api_gemini.js
 * 責務: Gemini API（LLM）との通信処理と応答のパース（シートは触らない）
 * 依存: js_utils.js の cleanSearchFormula() / fetchWithRetry() / ScriptCache の読み書き
 *       js_config.js の PROP_KEYS / GEMINI_FALLBACK_* / GEMINI_COOLDOWN_*
 *       js_gemini_catalog.js の GEMINI_MODELS / getActiveGeminiCatalog() / getGeminiModelConfig() /
 *                       resolveGeminiModel() / resolveThinkingLevel()
 *       js_prompts.js の build*Prompt()
 */

/**
 * 文字列に日次クォータ上限を示す手がかり（PerDay / per day 等）が含まれるか判定する
 * @param {any} value - 検査対象の値
 * @return {boolean}
 */
function hasDailyQuotaCue(value) {
  return typeof value === "string" && /per[\s_-]*day/i.test(value);
}

/**
 * Gemini API の HTTP ステータスコードとレスポンス本文からエラーを分類する（純粋関数）
 *
 * - "model_unavailable": HTTP 404（モデルが存在しない・廃止された）
 * - "quota_daily": HTTP 429 かつ本文に日次上限（PerDay / per day）の手がかりあり
 * - "rate_limited": 上記以外の HTTP 429（本文が JSON でない・details が無い場合も含む）
 * - "overloaded": HTTP 503（モデルの混雑）
 * - "server_error": 503 以外の 5xx（500 / 502 / 504 など）
 * - "other": 上記以外（400 / 401 / 403 など。フォールバック対象外）
 *
 * HTTP 応答の無い失敗や HTTP 200 の失敗（"network_error" / "invalid_response" / "max_tokens"）は
 * callGeminiApi() が付ける。例外は投げない。
 *
 * @param {number} code - HTTP ステータスコード
 * @param {string} [bodyText] - レスポンス本文
 * @return {"model_unavailable"|"quota_daily"|"rate_limited"|"overloaded"|"server_error"|"other"}
 */
function classifyGeminiError(code, bodyText) {
  if (code === 404) {
    return "model_unavailable";
  }
  if (code === 503) {
    return "overloaded";
  }
  if (code >= 500) {
    return "server_error";
  }
  if (code !== 429) {
    return "other";
  }
  if (typeof bodyText !== "string" || bodyText.trim() === "") {
    return "rate_limited";
  }

  let parsed = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch (e) {
    // 非 JSON 本文でも例外を投げず安全に rate_limited 扱いとする
    return "rate_limited";
  }

  const root =
    Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : parsed;
  if (!root || typeof root !== "object") {
    return "rate_limited";
  }

  const errObj =
    root.error && typeof root.error === "object" ? root.error : root;
  if (hasDailyQuotaCue(errObj.message) || hasDailyQuotaCue(errObj.status)) {
    return "quota_daily";
  }

  const details = Array.isArray(errObj.details) ? errObj.details : [];
  for (let i = 0; i < details.length; i++) {
    const detail = details[i];
    if (!detail || typeof detail !== "object") continue;

    // google.rpc.ErrorInfo 形式（reason / metadata）
    if (hasDailyQuotaCue(detail.reason)) {
      return "quota_daily";
    }
    if (detail.metadata && typeof detail.metadata === "object") {
      const metaKeys = Object.keys(detail.metadata);
      for (let k = 0; k < metaKeys.length; k++) {
        if (hasDailyQuotaCue(detail.metadata[metaKeys[k]])) {
          return "quota_daily";
        }
      }
    }

    // google.rpc.QuotaFailure 形式（violations[].quotaId / quotaMetric / description / subject）
    const violations = Array.isArray(detail.violations)
      ? detail.violations
      : [];
    for (let j = 0; j < violations.length; j++) {
      const v = violations[j];
      if (!v || typeof v !== "object") continue;
      if (
        hasDailyQuotaCue(v.quotaId) ||
        hasDailyQuotaCue(v.quotaMetric) ||
        hasDailyQuotaCue(v.description) ||
        hasDailyQuotaCue(v.subject)
      ) {
        return "quota_daily";
      }
    }
  }

  return "rate_limited";
}

/**
 * Gemini API の HTTP ステータスに応じた分かりやすいエラーメッセージを組み立てる
 * @param {number} code - HTTP ステータスコード
 * @param {string} [errorKind] - classifyGeminiError() の分類。"quota_daily" なら日次上限の案内にする
 * @return {string}
 */
function formatGeminiHttpErrorMessage(code, errorKind) {
  if (code === 401 || code === 403) {
    return (
      "Gemini API の認証に失敗しました (HTTP " +
      code +
      ")。APIキーを確認してください。"
    );
  }
  if (code === 404) {
    return (
      "指定された Gemini モデルが見つかりません (HTTP 404)。モデル設定を確認するか、しばらくしてから再試行してください。"
    );
  }
  if (code === 429 && errorKind === "quota_daily") {
    // 日次上限は「少し待てば直る」わけではないので、リセット時刻を案内する
    return (
      "Gemini API の 1 日あたりの利用上限に達しました (HTTP 429)。上限は日本時間の 16〜17 時（太平洋時間の 0 時）にリセットされます。別のモデルを選ぶか、リセット後に再試行してください。"
    );
  }
  if (code === 429) {
    return (
      "Gemini API の利用制限（レート制限）に達しました (HTTP 429)。少し時間をおいて再試行してください。"
    );
  }
  if (code === 503) {
    return (
      "Gemini のモデルが混雑しています (HTTP 503)。数分おいて再試行してください。"
    );
  }
  if (code >= 500) {
    return (
      "Gemini API サーバー側で一時的なエラーが発生しました (HTTP " +
      code +
      ")。時間をおいて再試行してください。"
    );
  }
  return (
    "Gemini API エラーが発生しました (HTTP " +
    code +
    ")。詳細はログを確認してください。"
  );
}

/**
 * 本文なしで返ったとき、安全性・規約によるブロックとみなす finishReason か判定する
 * （モデルを替えても直らないので切り替えない。RECITATION などモデルの出力次第のものは含めない）
 * @param {string} finishReason - candidates[0].finishReason
 * @return {boolean}
 */
function isGeminiBlockedFinishReason(finishReason) {
  return (
    [
      "SAFETY",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
      "ESCALATION",
      "PUP_LIMITED_DISABLED",
    ].indexOf(finishReason) !== -1
  );
}

/*******************************************************
 * Gemini API (generateContent) 共通呼び出し
 * - 1 回だけ送信し、失敗しても同じモデルへは再送しない（無料枠の 1 日の回数を浪費しないため。
 *   別モデルでのやり直しは callGeminiApiWithFallback() が行う）
 * - モデルIDとreasoning effort（thinkingLevel）を検証して送信する
 * - APIキーはURLではなく x-goog-api-key ヘッダーで送る（ログ等への漏洩防止）
 * - 応答の parts から思考パート（thought: true）を除外して本文テキストを連結する
 * @param {string} modelName - 使用するGeminiモデルID
 * @param {string} thinkingLevel - reasoning effort（minimal / low / medium / high / xhigh のうちモデルが対応するもの）
 * @param {string} promptText - 送信するプロンプト
 * @return {{ok: boolean, text?: string, code?: number, errorKind?: string, blockReason?: string, model: string, thinkingLevel: string, message?: string}}
 *******************************************************/
function callGeminiApi(modelName, thinkingLevel, promptText) {
  const model = resolveGeminiModel(modelName);
  const level = resolveThinkingLevel(model, thinkingLevel);

  const geminiApiKey = PropertiesService.getScriptProperties().getProperty(
    PROP_KEYS.GEMINI_API_KEY,
  );
  if (!geminiApiKey) {
    Logger.log("Gemini_API_KEY未設定");
    return {
      ok: false,
      errorKind: "api_key_missing",
      model: model,
      thinkingLevel: level,
      message: "Gemini APIキーが未設定です。",
    };
  }

  const apiUrl =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    model +
    ":generateContent";
  const payload = {
    contents: [{ role: "user", parts: [{ text: promptText }] }],
    generationConfig: {
      // Gemini 3.8 / 4 系は thinkingBudget ではなく thinkingLevel で指定する
      // （両方同時に送ると 400 エラー）
      thinkingConfig: { thinkingLevel: level },
    },
  };
  const options = {
    method: "POST",
    muteHttpExceptions: true,
    contentType: "application/json",
    headers: { "x-goog-api-key": geminiApiKey },
    payload: JSON.stringify(payload),
  };

  try {
    Logger.log(`Gemini API 呼び出し開始: model=${model}, effort=${level}`);
    let response;
    try {
      response = fetchWithRetry(apiUrl, options, "Gemini", 1);
    } catch (fetchErr) {
      logWithMaskedApiKeys("Gemini API との通信で例外: " + fetchErr);
      return {
        ok: false,
        errorKind: "network_error",
        model: model,
        thinkingLevel: level,
        message: "Gemini API との通信に失敗しました: " + maskApiKeys(fetchErr.message),
      };
    }
    const code = response.getResponseCode();
    const responseText = response.getContentText();
    Logger.log(`Gemini API 応答: HTTP ${code}`);

    if (code < 200 || code >= 300) {
      const errorKind = classifyGeminiError(code, responseText);
      logWithMaskedApiKeys(
        "Gemini APIエラー(HTTP " +
          code +
          ", kind=" +
          errorKind +
          "): " +
          responseText,
      );
      return {
        ok: false,
        code: code,
        errorKind: errorKind,
        model: model,
        thinkingLevel: level,
        message: formatGeminiHttpErrorMessage(code, errorKind),
      };
    }

    let result;
    try {
      result = JSON.parse(responseText);
    } catch (e) {
      logWithMaskedApiKeys("JSON解析エラー: " + e + "\nResponse: " + responseText);
      return {
        ok: false,
        code: code,
        errorKind: "invalid_response",
        model: model,
        thinkingLevel: level,
        message: "Gemini API のレスポンス解析に失敗しました。",
      };
    }

    if (result.promptFeedback && result.promptFeedback.blockReason) {
      Logger.log(
        "Gemini API request blocked. Reason: " +
          result.promptFeedback.blockReason,
      );
      return {
        ok: false,
        code: code,
        errorKind: "other",
        blockReason: result.promptFeedback.blockReason,
        model: model,
        thinkingLevel: level,
        message:
          "コンテンツ生成がブロックされました。理由: " +
          result.promptFeedback.blockReason,
      };
    }

    const candidate =
      result.candidates && result.candidates.length > 0
        ? result.candidates[0]
        : null;
    const parts =
      candidate && candidate.content && Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];
    // 思考パート・署名のみのパートを除外し、回答本文だけを連結
    const text = parts
      .filter(function (p) {
        return typeof p.text === "string" && !p.thought;
      })
      .map(function (p) {
        return p.text;
      })
      .join("");

    if (text.trim() === "") {
      const finishReason = candidate ? candidate.finishReason : "(なし)";
      logWithMaskedApiKeys(
        "Gemini応答からテキスト抽出失敗 (finishReason=" +
          finishReason +
          "): " +
          responseText,
      );
      if (isGeminiBlockedFinishReason(finishReason)) {
        return {
          ok: false,
          code: code,
          errorKind: "other",
          blockReason: finishReason,
          model: model,
          thinkingLevel: level,
          message:
            "コンテンツ生成がブロックされました。理由: " + finishReason,
        };
      }
      return {
        ok: false,
        code: code,
        errorKind:
          finishReason === "MAX_TOKENS" ? "max_tokens" : "invalid_response",
        model: model,
        thinkingLevel: level,
        message:
          finishReason === "MAX_TOKENS"
            ? "出力トークン上限に達し、回答が生成されませんでした。effortを下げて再試行してください。"
            : "Gemini の応答が空、または予期せぬ応答形式です。",
      };
    }

    return { ok: true, code: code, text: text, model: model, thinkingLevel: level };
  } catch (err) {
    logWithMaskedApiKeys("Gemini API 呼び出しで例外: " + err + "\nStack: " + err.stack);
    return {
      ok: false,
      errorKind: "other",
      model: model,
      thinkingLevel: level,
      message: "Gemini API 呼び出し中にエラーが発生しました: " + maskApiKeys(err.message),
    };
  }
}

/**
 * 日次クォータ上限（quota_daily）到達時のモデル冷却秒数を計算する（純粋計算）
 * Gemini API の日次上限（RPD）は太平洋時間（America/Los_Angeles）の 0 時にリセットされるため、
 * 次の太平洋時間 0 時までの残り秒数を算出し、GEMINI_COOLDOWN_MIN_SEC（60 秒）〜
 * GEMINI_COOLDOWN_MAX_SEC（21600 秒）にクランプして返す。
 *
 * @param {Date} [nowDate] - 基準日時（省略時は現在時刻）
 * @return {number} 冷却秒数（60〜21600 の整数）
 */
function computeDailyQuotaCooldownSec(nowDate) {
  const date =
    nowDate && typeof nowDate.getTime === "function" && !isNaN(nowDate.getTime())
      ? nowDate
      : new Date(Date.now());
  try {
    if (
      typeof Utilities === "undefined" ||
      !Utilities ||
      typeof Utilities.formatDate !== "function"
    ) {
      return GEMINI_COOLDOWN_MAX_SEC;
    }
    const timeStr = Utilities.formatDate(
      date,
      "America/Los_Angeles",
      "HH:mm:ss",
    );
    const match =
      typeof timeStr === "string"
        ? timeStr.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/)
        : null;
    if (!match) {
      return GEMINI_COOLDOWN_MAX_SEC;
    }
    const hour = parseInt(match[1], 10) % 24;
    const minute = parseInt(match[2], 10);
    const second = parseInt(match[3], 10);
    const elapsedSec = hour * 3600 + minute * 60 + second;
    const remainingSec = 86400 - elapsedSec;
    return Math.max(
      GEMINI_COOLDOWN_MIN_SEC,
      Math.min(GEMINI_COOLDOWN_MAX_SEC, remainingSec),
    );
  } catch (err) {
    Logger.log("日次クォータ冷却秒数の計算に失敗: " + err);
    return GEMINI_COOLDOWN_MAX_SEC;
  }
}

/**
 * フォールバック対象（別モデルでやり直す価値がある）のエラー種別かを判定する
 * 対象外の "api_key_missing"（キー未設定）と "other"（API キーの誤り・安全性ブロックなど）は、モデルを替えても直らないもの。
 * @param {string} errorKind - callGeminiApi() の errorKind
 * @return {boolean}
 */
function isFallbackableGeminiErrorKind(errorKind) {
  return (
    [
      "overloaded",
      "server_error",
      "network_error",
      "rate_limited",
      "quota_daily",
      "model_unavailable",
      "invalid_response",
      "max_tokens",
    ].indexOf(errorKind) !== -1
  );
}

/**
 * 冷却が明けるまで送っても成功しない原因（日次上限・404）かを判定する
 * それ以外の冷却（混雑・一時的な制限など）は「後回し」であり、ほかに候補が無ければ試してよい。
 * @param {string} errorKind - 冷却印の原因種別
 * @return {boolean}
 */
function isHardGeminiCooldownReason(errorKind) {
  return errorKind === "quota_daily" || errorKind === "model_unavailable";
}

/**
 * 指定モデルの冷却印（原因種別 errorKind）を ScriptCache に記録する（例外を投げない）
 * - "overloaded"        → 300 秒（5 分）
 * - "rate_limited" / "server_error" / "network_error" → 90 秒
 * - "quota_daily"       → 太平洋時間 0 時までの残り秒数（60〜21600 秒）
 * - "model_unavailable" → 21600 秒（6 時間）
 * - それ以外（"invalid_response" / "max_tokens" など、その回限りの失敗）→ 記録しない
 *
 * @param {string} modelId - モデル ID
 * @param {string} errorKind - エラー分類
 * @param {Date} [nowDate] - 日次冷却秒数計算の基準日時（省略時は現在時刻）
 */
function markGeminiModelCooldown(modelId, errorKind, nowDate) {
  const id = modelId ? String(modelId).trim() : "";
  if (!id) return;

  let ttlSec;
  if (errorKind === "overloaded") {
    ttlSec = GEMINI_COOLDOWN_OVERLOADED_SEC;
  } else if (errorKind === "rate_limited") {
    ttlSec = GEMINI_COOLDOWN_RATE_LIMITED_SEC;
  } else if (errorKind === "server_error" || errorKind === "network_error") {
    ttlSec = GEMINI_COOLDOWN_TEMPORARY_ERROR_SEC;
  } else if (errorKind === "quota_daily") {
    ttlSec = computeDailyQuotaCooldownSec(nowDate);
  } else if (errorKind === "model_unavailable") {
    ttlSec = GEMINI_COOLDOWN_MODEL_UNAVAILABLE_SEC;
  } else {
    return;
  }
  ttlSec = Math.max(
    GEMINI_COOLDOWN_MIN_SEC,
    Math.min(GEMINI_COOLDOWN_MAX_SEC, Math.floor(ttlSec)),
  );

  const saved = writeScriptCacheValue(
    GEMINI_COOLDOWN_CACHE_PREFIX + id,
    errorKind,
    ttlSec,
    "Gemini モデル冷却の記録に失敗",
  );
  if (saved) {
    Logger.log(
      "Gemini モデル冷却を記録: model=" +
        id +
        ", reason=" +
        errorKind +
        ", ttlSec=" +
        ttlSec,
    );
  }
}

/**
 * 指定モデルが冷却中であれば記録されている原因種別（errorKind）を返す。冷却中でなければ null（例外を投げない）
 * @param {string} modelId - モデル ID
 * @return {string|null}
 */
function getGeminiModelCooldownReason(modelId) {
  const id = modelId ? String(modelId).trim() : "";
  if (!id) return null;
  const val = readScriptCacheValue(
    GEMINI_COOLDOWN_CACHE_PREFIX + id,
    "Gemini モデル冷却状態の確認に失敗",
  );
  return typeof val === "string" && val.trim() !== "" ? val.trim() : null;
}

/**
 * 指定モデルが冷却中かを真偽値で返す
 * @param {string} modelId - モデル ID
 * @return {boolean}
 */
function isGeminiModelCoolingDown(modelId) {
  return getGeminiModelCooldownReason(modelId) !== null;
}

/**
 * 指定モデルの冷却印を消す（例外を投げない）
 * @param {string[]} modelIds - モデル ID の配列
 */
function removeGeminiModelCooldowns(modelIds) {
  removeScriptCacheValues(
    modelIds.map(function (id) {
      return GEMINI_COOLDOWN_CACHE_PREFIX + id;
    }),
    "Gemini モデル冷却の消去に失敗",
  );
}

/**
 * 全モデルの冷却印を消す（Gemini API キーの保存時と削除時に呼ぶ。例外を投げない）
 * 前のキーで付いた日次上限などの印を、新しいキーに引き継がないため。
 * 有効カタログに加えて組み込みのモデルも対象にする（後でカタログが組み込みに戻っても印が残らないように）。
 */
function clearGeminiModelCooldowns() {
  const ids = getActiveGeminiCatalog()
    .models.concat(GEMINI_MODELS)
    .map(function (m) {
      return m.id;
    })
    .filter(function (id, i, list) {
      return list.indexOf(id) === i;
    });
  removeGeminiModelCooldowns(ids);
  Logger.log("Gemini モデルの冷却印を消去しました");
}

/**
 * モデル ID に対応するカタログ上の表示名（label）を返す（無ければ ID そのもの）
 * @param {string} modelId - モデル ID
 * @return {string}
 */
function getGeminiModelDisplayLabel(modelId) {
  const config = getGeminiModelConfig(modelId);
  return config && config.label ? config.label : String(modelId || "");
}

/**
 * 駄目だったモデルと理由を、同じ理由ごとにまとめた短い文にする
 * 例: 「Gemini Helium・Gemini 4 Hydrogen が混雑中、Gemini 3.8 Flash が 1 日の利用上限」
 * @param {Array<{model: string, reason: string}>} failures - 試した順の失敗（モデルの重複なし）
 * @return {string}
 */
function summarizeGeminiFailures(failures) {
  const reasonTexts = {
    overloaded: "混雑中",
    rate_limited: "一時的な利用制限中",
    server_error: "一時的なエラー",
    network_error: "通信エラー",
    quota_daily: "1 日の利用上限",
    model_unavailable: "提供終了または利用不可",
    invalid_response: "応答の不備",
    max_tokens: "出力上限超過",
  };
  const groups = [];
  failures.forEach(function (f) {
    const text = reasonTexts[f.reason] || "一時的なエラー";
    let group = groups.find(function (g) {
      return g.text === text;
    });
    if (!group) {
      group = { text: text, labels: [] };
      groups.push(group);
    }
    group.labels.push(getGeminiModelDisplayLabel(f.model));
  });
  return groups
    .map(function (g) {
      return g.labels.join("・") + " が" + (/^\d/.test(g.text) ? " " : "") + g.text;
    })
    .join("、");
}

/**
 * モデル自動切り替え時のユーザー向け案内文を組み立てる
 * 例: 「Gemini Helium が混雑中のため、Gemini 3.8 Flash に切り替えました」
 * @param {Array<{model: string, reason: string}>} failures - 切り替え先より前に駄目だったモデル
 * @param {string} toModelId - 切り替え先のモデル ID
 * @return {string}
 */
function buildGeminiFallbackNotice(failures, toModelId) {
  return (
    summarizeGeminiFailures(failures) +
    "のため、" +
    getGeminiModelDisplayLabel(toModelId) +
    " に切り替えました"
  );
}

/**
 * どのモデルでも成功しなかったときのユーザー向けエラー文を、理由に合わせて組み立てる
 * @param {Array<{model: string, reason: string}>} failures - 駄目だったモデルと理由
 * @param {boolean} timedOut - 時間の予算切れで試していないモデルが残っているか
 * @param {string} [networkMessage] - 最後の通信エラーの文（全滅の原因が通信エラーだけのときに使う）
 * @return {string}
 */
function buildGeminiAllFailedMessage(failures, timedOut, networkMessage) {
  const has = function (reason) {
    return failures.some(function (f) {
      return f.reason === reason;
    });
  };
  const all = function (reason) {
    return (
      !timedOut &&
      failures.every(function (f) {
        return f.reason === reason;
      })
    );
  };
  if (all("model_unavailable")) {
    return "利用できるモデルが見つかりません。時間をおいてからページを再読み込みして再試行してください（解消しない場合は配布元にモデル定義の更新を依頼してください）。";
  }
  if (all("quota_daily")) {
    return "すべての Gemini モデルが 1 日の利用上限に達しています。上限は日本時間の 16〜17 時（太平洋時間の 0 時）にリセットされるので、その後に再試行してください。";
  }
  if (all("network_error") && networkMessage) {
    return networkMessage + "。時間をおいて再試行してください。";
  }

  let message =
    (timedOut
      ? "時間内に応答できる Gemini モデルがありませんでした（"
      : "どの Gemini モデルも応答できませんでした（") +
    summarizeGeminiFailures(failures) +
    "）。";
  // 日次上限・404・出力上限は数分待っても直らないので、それだけなら待つ案内は出さない
  // （時間切れなら、日次上限・404 のモデルのほかに試していないモデルが残っているので案内する）
  const canRecoverSoon = failures.some(function (f) {
    return (
      f.reason !== "max_tokens" &&
      (timedOut || !isHardGeminiCooldownReason(f.reason))
    );
  });
  if (canRecoverSoon) {
    message += "数分おいて再試行してください。";
  }
  if (has("quota_daily")) {
    message += "1 日の利用上限は日本時間の 16〜17 時にリセットされます。";
  }
  if (has("max_tokens")) {
    message += "effort を下げると成功することがあります。";
  }
  return message;
}

/*******************************************************
 * 自動フォールバック付き Gemini API 呼び出し
 * - 希望モデルから始めてカタログの並び順に進み、末尾まで行ったら先頭へ戻る。全モデルが対象で、
 *   1 回の呼び出しで同じモデルに 2 回は送らない
 * - 失敗したモデルには原因別の冷却印を付け、次の操作で無駄に送らないようにする
 * - 1 巡目は冷却中のモデルを飛ばす。1 巡目で成功しなければ、2 巡目で混雑・一時的な制限などで
 *   冷却中のモデルも試す（日次上限と 404 で冷却中のモデルには送らない）
 * - 400 / 401 / 403・安全性ブロックは、モデルを替えても直らないので切り替えずに止める
 * - 経過時間が GEMINI_FALLBACK_TIME_BUDGET_MS を超えたら、次のモデルを試し始めない
 * - Gemini API への実通信は必ず callGeminiApi() を経由する
 *
 * @param {string} modelName - 希望する Gemini モデル ID
 * @param {string} thinkingLevel - 希望する reasoning effort
 * @param {string} promptText - 送信するプロンプト
 * @return {{
 *   ok: boolean,
 *   text?: string,
 *   code?: number,
 *   errorKind?: string,
 *   blockReason?: string,
 *   model: string,
 *   thinkingLevel: string,
 *   requestedModel: string,
 *   fallbackFrom?: string,
 *   fallbackNotice?: string,
 *   message?: string
 * }}
 *******************************************************/
function callGeminiApiWithFallback(modelName, thinkingLevel, promptText) {
  const requestedModel = resolveGeminiModel(modelName);
  const requestedLevel = resolveThinkingLevel(requestedModel, thinkingLevel);

  // API キー未設定は冷却判定より前に確認する（全モデル冷却中でも「全モデル制限中」と誤表示しないため）
  let geminiApiKey = null;
  try {
    geminiApiKey = PropertiesService.getScriptProperties().getProperty(
      PROP_KEYS.GEMINI_API_KEY,
    );
  } catch (err) {
    Logger.log("Gemini_API_KEY 取得で例外: " + err);
  }
  if (!geminiApiKey) {
    Logger.log("Gemini_API_KEY未設定");
    return {
      ok: false,
      errorKind: "api_key_missing",
      model: requestedModel,
      thinkingLevel: requestedLevel,
      requestedModel: requestedModel,
      message: "Gemini APIキーが未設定です。",
    };
  }

  // 希望モデルを先頭に、カタログの並び順で一周する候補を作る（requestedModel は必ずカタログにある）
  const catalogIds = getActiveGeminiCatalog().models.map(function (m) {
    return m.id;
  });
  const startIndex = catalogIds.indexOf(requestedModel);
  const candidates = catalogIds
    .slice(startIndex)
    .concat(catalogIds.slice(0, startIndex));

  // 冷却中のモデルは 1 巡目から外し、送ってよい原因のものだけ 2 巡目に回す
  const failures = [];
  const recordFailure = function (modelId, reason) {
    const existing = failures.find(function (f) {
      return f.model === modelId;
    });
    if (existing) {
      existing.reason = reason;
    } else {
      failures.push({ model: modelId, reason: reason });
    }
  };
  const startedAt = Date.now();
  const deferred = [];
  let attemptedCount = 0;
  let timedOut = false;
  let networkMessage = "";

  /**
   * 候補 1 件に送る。処理を終えてよければ応答を、次の候補へ進むなら null を返す
   */
  const tryCandidate = function (candidateId) {
    // 希望モデルは正規化済みの effort、切り替え先は希望に関係なくそのモデルの既定 effort で送る
    // （モデルごとに対応レベルが違い、minimal などをそのまま送ると 400 になるため。挙動を予測しやすくする）
    const candidateLevel =
      candidateId === requestedModel
        ? requestedLevel
        : resolveThinkingLevel(candidateId, "");
    attemptedCount++;
    Logger.log(
      "Gemini 試行 #" +
        attemptedCount +
        ": " +
        candidateId +
        " (effort=" +
        candidateLevel +
        ", 希望モデル=" +
        requestedModel +
        ")",
    );
    const res = callGeminiApi(candidateId, candidateLevel, promptText);
    const errorKind = res.errorKind || "other";

    if (!res.ok && isFallbackableGeminiErrorKind(errorKind)) {
      markGeminiModelCooldown(candidateId, errorKind);
      recordFailure(candidateId, errorKind);
      if (errorKind === "network_error") networkMessage = res.message || "";
      Logger.log(
        "Gemini フォールバック対象エラー: model=" +
          candidateId +
          ", errorKind=" +
          errorKind +
          " -> 次の候補を確認します",
      );
      return null;
    }

    // 成功、または切り替えても直らない失敗。切り替えが起きていれば、成功・失敗を問わず
    // fallbackFrom / fallbackNotice を付ける（失敗時も利用者に切り替えの事実を伝えるため）
    const out = Object.assign({}, res, { requestedModel: requestedModel });
    if (candidateId !== requestedModel) {
      // 通知に書くのは、並び順で切り替え先より前のモデルだけ。failures には 1 巡目で飛ばした後ろのモデルも入って
      // いるが、含めると同じ切り替えでも 1 巡目と 2 巡目で文が変わり、画面の重複抑止（文の一致）が効かなくなる
      const toIndex = candidates.indexOf(candidateId);
      out.fallbackFrom = requestedModel;
      out.fallbackNotice = buildGeminiFallbackNotice(
        failures.filter(function (f) {
          return candidates.indexOf(f.model) < toIndex;
        }),
        candidateId,
      );
      Logger.log(
        "Gemini フォールバック" +
          (out.ok ? "成功" : "先で対象外エラー") +
          ": " +
          out.fallbackNotice,
      );
    }
    return out;
  };

  /**
   * 時間の予算が残っているか（最初の 1 件は必ず送る）。切れていたら timedOut を立てる
   */
  const hasTimeBudget = function () {
    const elapsedMs = Date.now() - startedAt;
    if (attemptedCount === 0 || elapsedMs < GEMINI_FALLBACK_TIME_BUDGET_MS) {
      return true;
    }
    timedOut = true;
    Logger.log(
      "Gemini フォールバック打ち切り: 経過時間上限 (" +
        elapsedMs +
        "ms >= " +
        GEMINI_FALLBACK_TIME_BUDGET_MS +
        "ms) に到達",
    );
    return false;
  };

  // 1 巡目: 冷却していないモデル
  for (let i = 0; i < candidates.length; i++) {
    const candidateId = candidates[i];
    const cooldownReason = getGeminiModelCooldownReason(candidateId);
    if (cooldownReason) {
      const isHard = isHardGeminiCooldownReason(cooldownReason);
      Logger.log(
        "Gemini フォールバック: " +
          candidateId +
          " は冷却中のため" +
          (isHard ? "スキップ" : "後回し") +
          " (reason=" +
          cooldownReason +
          ")",
      );
      recordFailure(candidateId, cooldownReason);
      if (!isHard) deferred.push(candidateId);
      continue;
    }
    if (!hasTimeBudget()) break;
    const out = tryCandidate(candidateId);
    if (out) return out;
  }

  // 2 巡目: 混雑・一時的な制限などで後回しにしたモデル（1 巡目で送ったモデルは含まれない）
  for (let i = 0; i < deferred.length && !timedOut; i++) {
    if (!hasTimeBudget()) break;
    const out = tryCandidate(deferred[i]);
    if (out) {
      // 応答できたモデルを次の操作でまた後回しにしないよう、冷却印を消す
      if (out.ok) removeGeminiModelCooldowns([deferred[i]]);
      return out;
    }
  }

  Logger.log(
    "Gemini フォールバック失敗終了: requestedModel=" +
      requestedModel +
      ", attempted=" +
      attemptedCount +
      ", timedOut=" +
      timedOut +
      ", failures=" +
      JSON.stringify(failures),
  );

  return {
    ok: false,
    errorKind: failures[0].reason, // 先頭は必ず希望モデル
    model: requestedModel,
    thinkingLevel: requestedLevel,
    requestedModel: requestedModel,
    message: buildGeminiAllFailedMessage(failures, timedOut, networkMessage),
  };
}

/*******************************************************
 * PubMed 中核検索式生成 (Gemini)
 * 日付範囲・論文タイプ・全文フリー条件はサーバー側で機械結合するため、
 * Gemini には中核の主題検索式のみを生成させる。
 * @param {string} userQuery - ユーザーが入力した主要キーワード・著者条件
 * @param {string} modelName - 使用するGeminiモデルID (例: "gemini-3.8-flash")
 * @param {string} thinkingLevel - reasoning effort（未指定時はモデルのデフォルト）
 * @return {{ok: boolean, formula?: string, model?: string, thinkingLevel?: string, errorKind?: string, fallbackNotice?: string, message?: string}}
 *   成功時は formula に中核検索式。失敗時は message に画面へ出す理由
 *******************************************************/
function generatePubMedSearchFormula(userQuery, modelName, thinkingLevel) {
  Logger.log(
    `generatePubMedSearchFormula: model=${modelName}, effort=${thinkingLevel}, query=${userQuery}`,
  );

  const promptText = buildSearchFormulaPrompt(userQuery);
  const res = callGeminiApiWithFallback(modelName, thinkingLevel, promptText);
  if (!res.ok) {
    const failRes = {
      ok: false,
      model: res.model,
      thinkingLevel: res.thinkingLevel,
      errorKind: res.errorKind,
      message: res.message,
    };
    if (res.fallbackNotice) {
      failRes.fallbackNotice = res.fallbackNotice;
    }
    return failRes;
  }

  // removeMarkdown() は使わない: PubMed の前方一致 * や _ を強調記号とみなして消してしまうため
  const formula = cleanSearchFormula(res.text);
  Logger.log("Gemini生成中核検索式 (整形後): " + formula);
  if (formula === "") {
    const emptyRes = {
      ok: false,
      model: res.model,
      thinkingLevel: res.thinkingLevel,
      message:
        "検索式の生成結果が空でした。キーワードを見直して再試行してください。",
    };
    if (res.fallbackNotice) {
      emptyRes.fallbackNotice = res.fallbackNotice;
    }
    return emptyRes;
  }
  const okRes = {
    ok: true,
    formula: formula,
    model: res.model,
    thinkingLevel: res.thinkingLevel,
  };
  if (res.fallbackNotice) {
    okRes.fallbackNotice = res.fallbackNotice;
  }
  return okRes;
}

/*******************************************************
 * PubMed 中核検索式の対話的調整 (Gemini)
 * 現在の中核検索式と総ヒット数・調整方向（絞る/広げる/カスタム）をもとに改訂案を生成する。
 * @param {object} refineParams - buildRefineSearchFormulaPrompt に渡すパラメータ
 * @param {string} modelName - 使用するGeminiモデルID
 * @param {string} thinkingLevel - reasoning effort
 * @return {{ok: boolean, formula?: string, model?: string, thinkingLevel?: string, errorKind?: string, fallbackNotice?: string, message?: string}}
 *******************************************************/
function refinePubMedSearchFormulaViaGemini(
  refineParams,
  modelName,
  thinkingLevel,
) {
  const p = refineParams || {};
  if (!p.currentCoreFormula || String(p.currentCoreFormula).trim() === "") {
    const resolvedModel = resolveGeminiModel(modelName);
    return {
      ok: false,
      model: resolvedModel,
      thinkingLevel: resolveThinkingLevel(resolvedModel, thinkingLevel),
      message: "調整対象の中核検索式が空です。",
    };
  }
  Logger.log(
    `refinePubMedSearchFormulaViaGemini: model=${modelName}, effort=${thinkingLevel}, direction=${p.direction || "custom"}`,
  );

  const promptText = buildRefineSearchFormulaPrompt(p);
  const res = callGeminiApiWithFallback(modelName, thinkingLevel, promptText);
  if (!res.ok) {
    const failRes = {
      ok: false,
      model: res.model,
      thinkingLevel: res.thinkingLevel,
      errorKind: res.errorKind,
      message: res.message,
    };
    if (res.fallbackNotice) {
      failRes.fallbackNotice = res.fallbackNotice;
    }
    return failRes;
  }

  const formula = cleanSearchFormula(res.text);
  Logger.log("Gemini調整後中核検索式 (整形後): " + formula);
  if (formula === "") {
    const emptyRes = {
      ok: false,
      model: res.model,
      thinkingLevel: res.thinkingLevel,
      message:
        "検索式の調整結果が空でした。指示を見直して再試行してください。",
    };
    if (res.fallbackNotice) {
      emptyRes.fallbackNotice = res.fallbackNotice;
    }
    return emptyRes;
  }
  const okRes = {
    ok: true,
    formula: formula,
    model: res.model,
    thinkingLevel: res.thinkingLevel,
  };
  if (res.fallbackNotice) {
    okRes.fallbackNotice = res.fallbackNotice;
  }
  return okRes;
}
