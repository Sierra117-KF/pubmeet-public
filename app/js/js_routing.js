// PubMeet - Copyright (C) 2025-2026 Sierra117-KF
// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/Sierra117-KF/pubmeet-public

/**
 * js_routing.js
 * 責務: WebアプリのGETリクエスト処理とHTMLテンプレートのインクルード
 * 依存: js_settings.js の getInitialAppState()
 *
 * 下の @OnlyCurrentDoc は、スプレッドシートの権限を「このスクリプトがバインドされた
 * スプレッドシートだけ」に絞る注釈（すべてのスプレッドシートへのアクセスを求めない）。
 * そのため、別のスプレッドシートを開いたり作成したりする API や Google ドライブ操作用
 * API は使えない（GAS の自動スコープ検出はコメント内の識別子にも反応するため、
 * 具体的な API 名はここに書かない）。tools/check.mjs が注釈の有無と不使用を検査する。
 */

/** @OnlyCurrentDoc */

/**
 * WebアプリのGETリクエストを処理し、HTMLを表示します。
 * URLパラメータに基づいてメインページまたはマニュアルページを表示します。
 * @param {Object} e - リクエストパラメータ
 * @return {HtmlOutput} HTML出力
 */
function doGet(e) {
  // URLクエリパラメータを確認
  const page =
    e && e.parameter && e.parameter.page ? e.parameter.page : "index";

  // ページに基づいて適切なHTMLを返す
  if (page === "manual") {
    return HtmlService.createTemplateFromFile("manual_index")
      .evaluate()
      .setTitle("PubMeet マニュアル")
      .addMetaTag("viewport", "width=device-width, initial-scale=1")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
  } else {
    const template = HtmlService.createTemplateFromFile("html_index");
    // 初期表示用のデータを JSON で埋め込み、起動時のサーバー往復を省く。
    // html_index.html では <?= ?>（HTML エスケープされる）で data 属性に入れる。
    // 失敗したら "null" を渡し、フロントは従来どおり個別に取得する。
    let initialStateJson = "null";
    try {
      initialStateJson = JSON.stringify(getInitialAppState());
    } catch (err) {
      Logger.log("初期データの生成に失敗: " + err + "\nStack: " + err.stack);
    }
    template.initialStateJson = initialStateJson;
    return template
      .evaluate()
      .setTitle("PubMeet")
      .addMetaTag("viewport", "width=device-width, initial-scale=1")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
  }
}

/**
 * マニュアルページを表示する関数
 * @return {string} マニュアルページのURL
 */
function showManualPage() {
  try {
    // マニュアルページのURLを返す（doGet で ?page=manual として処理される）
    return ScriptApp.getService().getUrl() + "?page=manual";
  } catch (error) {
    Logger.log("showManualPageでエラー: " + error);
    return null;
  }
}

/**
 * HTMLテンプレート内で他のHTMLファイル（CSSやJS用）をインクルードするための関数
 * 例: <?!= include('JavaScript'); ?> <?!= include('CSS'); ?>
 */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}
