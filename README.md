# よりみち釣り桟橋（Webマルチプレイ3D釣り）

リンクを開けば誰でも入れて、全員が同じ1つの桟橋サーバーに集まって一緒に釣れる3D釣りゲーム。
部屋コードなし。PC（横画面・マウス・キーボード）とiPhone（縦画面・タッチ）両対応。

## 遊び方

1. 名前を入れて入室（最大30人）
2. 「投げる」でキャスト。魚影が寄って「！」が出たら「合わせる！」
   （早すぎ・遅すぎは逃げられる）
3. 長押しで巻く。魚が暴れて赤くなったら離す。テンションがMAXになると糸が切れる
4. 釣れると魚が跳ね上がり、サイズ・品種・価格が表示される

- 移動：A/D・矢印キー、ドラッグ、◀▶ボタン
- Spaceキーでも投げる／合わせる／長押し巻き（チャット入力中は無効）
- チャットとスタンプ（👍🎣🎉など）あり。釣果は全員にフィード表示
- 魚13種・品種5種・価格計算はDiscord釣りと同一テーブル
  （長靴5コイン〜伝説のクマ魚5,000コイン、品種倍率 最大10倍）

> **コインについて**：コイン合計と図鑑はこのWeb版の中だけの記録で、各端末の
> localStorageに保存されます。**Discordのコインとはまだ連携していません。**

## 構成

- 依存ゼロNode.js（>=18）：`server.js` のみ。`public/index.html` 単一ファイル
- 状態配信はSSE（`/api/events`）、操作はPOST（`/api/join`, `/api/action`）
- 魚の抽選・アタリ時刻・フッキング判定・リール最低時間の検証はサーバー権威
  （魚は釣り上げるまでクライアントに送られない）
- 3DはThree.js（jsdelivr CDN、失敗時はunpkgへフォールバック）
- 効果音はWebAudio生成、外部音声ファイルなし

## ローカル起動

```sh
cd yorimichi-fishing-3d
node server.js          # http://localhost:3000
# ポート変更: PORT=8080 node server.js
```

テスト：

```sh
node test/smoke.mjs     # 2人入室〜釣り一連〜チャット/スタンプを通しで検証
```

テスト用にアタリ時間を短縮する環境変数：
`FISHING_BITE_MIN_MS` / `FISHING_BITE_MAX_MS`（デフォルト 2500〜7000ms）

## Renderデプロイ

`render.yaml` 同梱（サービス名 `yorimichi-fishing`、freeプラン、
healthCheckPath `/api/health`、autoDeploy有効）。

1. このフォルダをGitHubリポジトリにpush
2. Renderで「New + → Blueprint」からリポジトリを選択（またはWeb Serviceを手動作成し
   Build Command `npm install` / Start Command `npm start`）
3. デプロイ完了後、発行されたURLを共有すれば誰でも入れる

注意：無料プランは無アクセスでスリープし、初回アクセスに数十秒かかることがある。
プレイヤー状態はメモリ上のみで、再起動すると全員退室扱いになる（コイン・図鑑は端末側に残る）。
