# よりみち釣り桟橋（Webマルチプレイ3D釣り）

リンクを開いてDiscordでログインすれば、全員が同じ1つの桟橋サーバーに集まって一緒に釣れる3D釣りゲーム。
部屋コードなし。PC（横画面・マウス・キーボード）とiPhone（縦画面・タッチ）両対応。

## 遊び方

1. Discordでログインして入室（最大30人、名前はDiscordの表示名で固定）。桟橋と後ろの島の広場を自由に歩き回れる
2. 釣りは海側の桟橋で、ボタン／Spaceを**長押し**してパワーを溜め、離してキャスト
   （パワー75以上の遠投でレア魚率アップ）
3. 待っている間に現れる**Shake!**ボタンを押すとアタリが早まる（SpaceでもOK）。
   「！」が出たらすぐ合わせる（早すぎ・遅すぎは逃げられる）
4. **リールバー**：長押しで白バーが右、離すと左へ動く。魚アイコンに重ね続けると
   進捗が溜まり、外れると減る。100%で釣り上げ、0%で逃げられる。
   レアリティが高い魚ほど速く・不規則に逃げ、外れたときの進捗減少も大きい
5. 釣った魚はバッグ（40匹まで）に入る。広場の屋台の商人に近づいて話す
   （Eキー）と、魚を売ってコインにしたり、竿や餌や船を買ったりできる
6. 船を買ったら桟橋東端の**船着き場**から別の島へ航海できる。島ごとに釣れる魚と
   お店の品揃え（竿・餌・船）が違う（良い商品ほど遠い島で販売）

- 移動：PCはWASD・矢印キー（Shift長押しで走る）、右ドラッグ（Pointer Lockでカーソル固定）／
  左ドラッグで視点回転、ホイールでズーム。Shift短押しでシフトロック（Roblox風。カーソルを
  画面中央に固定しマウス移動でカメラ回転、キャラはカメラの向きを向く。Shift短押し／Escで解除）。
  スマホは左下バーチャルスティックで移動（大きく倒すと走る）、画面右側ドラッグで視点、ピンチでズーム
- 三人称カメラが自キャラを追従。他プレイヤーの位置・向き・歩行も同期表示
- Spaceキーでも長押しキャスト／Shake／合わせる／バー操作（チャット入力中は無効）
- 管理者専用スペクテーター：PCでVキー切替。自由飛行カメラ（WASD＋Space上昇／C下降、
  ドラッグ視点、ホイールで速度調整、Shiftで加速）で観察でき、姿は他プレイヤーに
  見えず人数にも含まれない。釣り・売買・船は不可、チャットは可。もう一度Vで戻る
- チャットとスタンプ（👍🎣🎉など）あり。釣果は全員にフィード表示
- 魚は全54種（島ごとに専用プール。長靴5〜火山クマ魚12,000コイン）。
  レアリティ7段階（コモン〜シークレット）、変異6種（なし／良型／大物／発光／黄金／虹色、
  最大10倍）、重さkg付き。価格＝基本×サイズ倍率×変異倍率
- 竿9本（木の竿〜火山の竿）：Luck（レア魚率）／Lure（アタリ短縮）／
  バー幅／粘り／耐荷重の性能差。レベル条件あり。装備竿は見た目にも反映され他者にも見える。
  販売島が分かれていて、島限定の竿（夕凪の竿・珊瑚の竿・星屑の竿・火山の竿）もある
  （所有済みの竿はどこでも装備可）
- 餌7種（ミミズ／エビ／イカの切り身＋島限定の夕凪アミ・サンゴエビ・
  星屑プランクトン・溶岩ミミズ。5個単位で購入、装備はバッグから、キャストごとに1個消費）
- ショップの品揃えは島ごとに違う（下表）。販売島以外では「○○島で買えるよ」と
  表示され購入できず、購入可否（販売島・必要レベル・残高）はサーバーでも検証される
- 釣るたびXPを獲得してレベルアップ。名前表示にもLvが出る

## 島と船

島は5つ。初回スポーンはよりみち島で、ログイン中は最後に辞めた場所
（島・座標・向き、アカウント単位でサーバー保存）から再開する。保存した島が
削除されていたり範囲外だったりする場合はよりみち島の初期位置から。
航海中に切断した場合は到着先の下船位置から、スペクテーターの飛行位置は
保存されない。船がないと他島へ行けない。
島ごとに**釣れる必要レベル**があり、レベル不足ではその島で全く釣れない
（キャストをサーバーが拒否する）。船での移動と商人の利用はレベル不足でもできる。

| 島 | 位置 | 必要レベル | 商人 | 品揃え（竿／餌／船） | 魚 | 期待値（Luck0実測） |
|---|---|---|---|---|---|---|
| 🏝 よりみち島 | 原点 | Lv1 | 商人まる | 木・竹／ミミズ・エビ／木のボート | 17種（イワシ〜伝説のクマ魚） | 約59コイン |
| 🌅 夕凪島 | 東 | Lv3 | 商人ゆう | カーボン・夕凪・水色／ミミズ・エビ・夕凪アミ／木・モーター | 11種（カサゴ〜夕凪タイ） | 約112コイン（約1.9倍） |
| ✨ 星屑島 | 北西 | Lv6 | 商人ほし | クマ・星屑／イカ・星屑プランクトン／モーター・星屑ヨット | 10種（メンダコ〜星屑クマ魚） | 約172コイン（約2.9倍） |
| 🪸 珊瑚島 | 北東 | Lv8 | 商人らら | 水色・珊瑚・クマ／エビ・イカ・サンゴエビ／モーター・珊瑚カタマラン・ジェット | 8種（ルリスズメダイ〜珊瑚クマ魚） | 約213コイン（約3.6倍） |
| 🌋 火山島 | 南西 | Lv12 | 商人ほむら | クマ・火山／イカ・溶岩ミミズ／ジェット・溶岩ジェット | 8種（火山エビ〜火山クマ魚） | 約319コイン（約5.4倍） |

竿カタログ（価格／必要レベル／Luck／Lure／バー幅のもとになるControl／粘り／耐荷重）：
木の竿 0・Lv1・0/0/0/0・10kg、竹の竿 300・Lv2・10/10/5/6・25kg、
カーボン竿 800・Lv4・25/20/10/12・60kg、夕凪の竿 1,200・Lv5・35/28/14/16・90kg、
水色の竿 2,000・Lv7・45/35/18/22・150kg、珊瑚の竿 3,500・Lv8・60/40/24/28・250kg、
伝説のクマ竿 5,000・Lv10・80/50/28/35・999kg、星屑の竿 8,000・Lv11・95/55/34/42・600kg、
火山の竿 15,000・Lv14・120/65/40/50・1,500kg。
Luck実測（20万回）では、火山島で火山の竿＋溶岩ミミズ（Luck175）の期待値は
約371コインで、Luck0の約322コインから約15%増（餌代90コイン/回は別途）。
島限定餌は利益目的というより、レア魚狙い・アタリ短縮・粘りのための贅沢品。

船は商人のお店の「船」タブで購入。安い船は遅く、高い船は速い。
所有と選択中はセーブに保存され、複数所有時は船着き場で乗り換えできる。

| 船 | 価格 | 速さ | 販売島 | よりみち→夕凪 | よりみち→星屑 | よりみち→珊瑚 | よりみち→火山 |
|---|---|---|---|---|---|---|---|
| 🛶 木のボート | 500 | 4.2 | よりみち・夕凪 | 約19秒 | 約22秒 | 約30秒 | 約26秒 |
| 🚤 モーターボート | 2,000 | 8 | 夕凪・星屑・珊瑚 | 約10秒 | 約12秒 | 約16秒 | 約14秒 |
| ⛵ 珊瑚カタマラン | 4,000（Lv8） | 10.5 | 珊瑚 | 約8秒 | 約9秒 | 約12秒 | 約10秒 |
| 🛥 水色ジェット | 6,000 | 12.5 | 珊瑚・火山 | 約6秒 | 約7秒 | 約10秒 | 約9秒 |
| ⛵ 星屑ヨット | 9,000（Lv6） | 14 | 星屑 | 約6秒 | 約7秒 | 約9秒 | 約8秒 |
| 🚀 溶岩ジェット | 12,000（Lv12） | 16 | 火山 | 約5秒 | 約6秒 | 約8秒 | 約7秒 |

- 出航は各島の桟橋東端の船着き場から。行き先を選ぶとアバターが船に乗って海上を移動し、
  他プレイヤーにも船と移動が見える。航海中は釣り・買い物不可、到着で自動下船
- 魚の抽選はサーバーがキャスト位置の島を判定して島別プールから行う。
  図鑑は島ごとの見出し付き（必要レベルも表示）
- レベル判定は、サーバーが把握しているレベル（入室時にセーブから読み取り、
  セーブ保存・プロフィール同期で更新）で行う

## 島・魚のリアルタイム追加（管理者向け）

島と魚の定義はサーバーがデータとして持ち、`GET /api/world` とSSEの
`world` イベントで全クライアントへ配信される。クライアントは定義から
島・商人・図鑑・魚モデルを組み立てるため、管理者がAPIで島・魚を
追加・削除すると、**プレイ中の全員の画面に再起動・再読み込みなしで
島が出現・消去され、すぐ釣れる**。追加定義はTurso
（`fishing_world_defs` テーブル）に保存され、サーバー再起動後も残る。
Turso未設定の環境ではメモリ保持のみで、再起動で追加分は消える。

認証は、管理者（指定Discord ID）のログインセッション、または
コイン同期と同じ共有秘密を `x-coin-sync-secret` ヘッダーで送る方式。
秘密の値自体はこの文書には書かない（Renderの環境変数とBot側設定を参照）。

島定義には品揃え `shop: { rods: [...], baits: [...], boats: [...] }`
（商品IDの配列）も含められる。省略した場合は必要レベルに応じた
既定の品揃えになる。不明な商品IDを含む定義は400で拒否される。
商品カタログ自体は `GET /api/world` の `catalog` で配信される。

```sh
# 現在の定義を見る
curl https://yorimichi-fishing.onrender.com/api/world

# 島を追加する（魚を1種以上含める。座標は既存島と中心間45以上離す）
curl -X POST https://yorimichi-fishing.onrender.com/api/admin/world/islands \
  -H 'Content-Type: application/json' -H 'x-coin-sync-secret: <共有秘密>' \
  -d '{"island":{"id":"himawari","name":"ひまわり島","icon":"🌻","ox":0,"oz":-140,
       "requiredLevel":5,"merchant":"商人はな","desc":"ひまわり畑の島",
       "shop":{"rods":["carbon","yunagi"],"baits":["ami"],"boats":["motor"]},
       "theme":{"sand":"#f2e3a1","grass":"#8fce62","leaves":["#5da85f","#74c476"],
                "stallRoofs":["#ffd166","#ff8fa3"],"stallLabels":["魚買取・釣り具","ひまわり屋"]},
       "fish":[{"name":"ひまわり魚","value":80,"weight":10,"minCm":15,"maxCm":35,
                "rarity":"レア","color":"#ffd166","model":"fish"}]}}'

# 既存の島に魚を1種追加する
curl -X POST https://yorimichi-fishing.onrender.com/api/admin/world/fish \
  -H 'Content-Type: application/json' -H 'x-coin-sync-secret: <共有秘密>' \
  -d '{"islandId":"home","fish":{"name":"アユ","value":60,"weight":6,"minCm":15,"maxCm":30,
       "rarity":"レア","color":"#a8d8b9","model":"long"}}'

# 追加した魚・島を削除する（組み込みの島・魚は削除不可）
curl -X DELETE https://yorimichi-fishing.onrender.com/api/admin/world/fish \
  -H 'Content-Type: application/json' -H 'x-coin-sync-secret: <共有秘密>' \
  -d '{"islandId":"home","name":"アユ"}'
curl -X DELETE https://yorimichi-fishing.onrender.com/api/admin/world/islands/himawari \
  -H 'x-coin-sync-secret: <共有秘密>'
```

定義の制約（不正な定義は400／409で拒否され、クライアントは壊れない）：

- 島IDは英小文字で始まる英数字・`-`・`_`（2〜32文字）、島名は20文字まで
- 座標は±400以内、他の島と中心間45未満は不可。島は最大20、1島の魚は最大40種
- 必要レベルは1〜50。魚の基本価格1〜100,000、出現重み0.01〜100、
  サイズは `1 <= minCm <= maxCm <= 2000`
- レアリティはコモン／アンコモン／レア／エピック／レジェンダリー／
  ミシック／シークレットのいずれか。魚名は全島を通じて重複不可（図鑑のキー）
- `model` は fish／flat／long／squid／octopus／crab／boot／bear／angler／round
- テーマ色は `#rrggbb` 形式。省略した色は既定色になる
- 島を削除すると、その島にいる・向かっているプレイヤーはよりみち島へ戻される
- 同じIDで島を再POSTすると追加島の定義を更新できる（組み込み島は上書き不可）

> **コインについて**：コインはDiscordのコインと統一です。魚を売るとDiscordコインが
> 増え、竿・餌・船を買うと減ります（Botとの同期で反映まで最大30秒ほど）。
> 旧Webコインと旧バッグの魚は初回に一度だけ合算・移行されます。
> レベル・竿・餌・船・図鑑はDiscordアカウントに保存され、端末を変えても引き継げます。

## Discordログイン＋アカウント保存

認証設定済みの環境では**Discordログインが必須**で、ログインしないと入室できない
（サーバー側の入室APIでもセッションを検証する）。名前はDiscordの表示名で固定され、
入室パネルでは変更できない。入室パネルの「Discordでログイン」からログインすると、
セーブ（レベル・竿・餌・船・図鑑）がサーバー側DB（Turso）に
自動保存され、スマホでもPCでも同じデータで遊べる。

- 初回ログイン時にサーバー側セーブが無ければ、今の端末のローカルセーブを移行する
- 両方にある場合は更新時刻が新しい方を採用する
- 保存は変更の約2秒後に自動送信（目標表示の下に「☁ 保存済み HH:MM」が出る）。
  送信に失敗してもゲームは止まらず、次回の変更時に再送する
- セッションはHMAC署名クッキー（HttpOnly、30日）。ログアウトは入室パネルから

### 有効化に必要な設定（管理者向け）

環境変数が揃っていない環境（ローカル開発・テスト）ではログイン機能は無効になり、
従来通り名前入力＋ゲスト入室（localStorage保存）で動く。

| 環境変数 | 内容 |
|---|---|
| `DISCORD_CLIENT_ID` | DiscordアプリのClient ID |
| `DISCORD_CLIENT_SECRET` | DiscordアプリのClient Secret |
| `TURSO_DATABASE_URL` | Turso DBのURL（`libsql://…` または `https://…`） |
| `TURSO_AUTH_TOKEN` | Turso DBの認証トークン |
| `SESSION_SECRET` | 任意。セッション署名用（無ければClient Secretから導出） |
| `AUTH_RELAY_URL` | 任意。Discord通信を中継するCloudflare WorkerのURL（下記リレー方式） |
| `COIN_SYNC_SECRET` | コイン統一のBot同期用共有秘密（Bot側 `config/coin_sync.json` の `secret` と同じ値） |

手順：

1. [Discord Developer Portal](https://discord.com/developers/applications) で
   アプリを作成（または既存アプリを使う）。OAuth2 → Redirects に
   `https://yorimichi-fishing.onrender.com/auth/discord/callback` を登録する
   （ローカル確認用に `http://localhost:3000/auth/discord/callback` も追加可）。
   Client IDとClient Secretを控える
2. [Turso](https://turso.tech/) でDBを作成し、URLと認証トークンを発行する
   （テーブル `fishing_accounts` は初回ログイン時に自動作成される）
3. RenderのWeb Service（yorimichi-fishing）→ Environment に上記の環境変数を設定し、
   再デプロイする。設定後にページを開くと入室パネルにログインボタンが出る

### Cloudflareリレー方式（Discordの429回避）

Renderの共有IPがDiscordのレート制限を受け、ログインが `token429` で失敗することが
ある。その場合はトークン交換とユーザー情報取得だけをCloudflare Worker経由にする。
中継Workerは `auth-relay/`（Worker名 `yorimichi-fishing-auth`）。

仕組み：釣りサーバー → Worker（`POST /token`・`POST /me`）→ Discord。
呼び出し元認証はヘッダ `x-relay-key`（SHA-256 hex(Client Secret)）で、
Client Secretを知る釣りサーバーだけが中継を使える。新しい共有秘密は作らない。

設定手順（管理者向け）：

1. `auth-relay/` で `npx -y wrangler@4 deploy` してWorkerをデプロイする
   （本番URL：`https://yorimichi-fishing-auth.iroi99249.workers.dev`）
2. Cloudflareダッシュボード → Workers & Pages → `yorimichi-fishing-auth` →
   Settings → Variables and Secrets で、次の2つを登録する
   （どちらも Secret として登録してよい。値はRenderに入れたものと同じ）：
   - `DISCORD_CLIENT_ID`
   - `DISCORD_CLIENT_SECRET`
3. RenderのWeb Service（yorimichi-fishing）→ Environment に
   `AUTH_RELAY_URL` = 手順1のWorker URL を追加して再デプロイする

`AUTH_RELAY_URL` が未設定なら従来通り釣りサーバーから直接Discordへ通信する。
リレー方式でもRedirect URIの登録先は変わらない（コールバックは釣りサーバーのまま）。

## コイン統一（Discordコイン）

Webコインは廃止し、残高の正本はDiscord Bot側のコイン（economy）です。

- 釣った魚はサーバーのバッグ（Turso `fishing_bag`）に記録され、売却は記録のある
  魚だけ・金額はサーバー計算。竿・餌・船の購入もサーバー価格表で残高チェックし、
  取引は台帳（`fishing_ledger`）に記録される。ブラウザ保存のコイン値は使わない
- Botが約20秒ごとに `/api/coin-sync/pending` で台帳を受け取り、Discord残高へ反映して
  `/api/coin-sync/confirm` で確定残高を送り返す。デイリー・株・送金などDiscord側の
  増減もこの確定残高で釣り側へ伝わる。取引IDで冪等なので二重適用はない
- 旧Webコインと旧バッグは初回ログイン時に一度だけ合算・移行される
- Discordコイン未参加者はBot側の初期残高1000コインが付く
- Bot停止中も釣りと売買は続けられ、台帳はTursoに溜まって復旧後に同期される。
  同時使用の競合で残高がマイナスになる場合は0で止めて取引履歴に記録される
- 画面の残高は即時表示（確定残高＋未同期分）。目標表示の下に同期状態が出る

### 有効化に必要な設定（管理者向け）

共有秘密を1つ決めて、両側に同じ値を設定する（Botトークンは使わない）。

1. RenderのWeb Service（yorimichi-fishing）→ Environment に
   `COIN_SYNC_SECRET` = 決めた共有秘密 を追加して再デプロイする
2. Bot側 `~/MUSE_DISCORD_BOT/config/coin_sync.json` を作る：

   ```json
   {"url": "https://yorimichi-fishing.onrender.com", "secret": "同じ共有秘密"}
   ```

3. Botを再起動する。設定が無い間は同期だけ無効で、釣りと台帳の蓄積は続く

## 構成

- 依存ゼロNode.js（>=18）：`server.js` のみ。`public/index.html` 単一ファイル
- 状態配信はSSE（`/api/events`）、操作はPOST（`/api/join`, `/api/action`）
- DiscordログインはOAuth2（`/auth/discord` → `/auth/discord/callback`）、
  セーブ同期は `/api/me`・`/api/save`（GET/PUT）。保存先はTurso HTTP API。
  Discordへの通信は任意でCloudflare Worker（`auth-relay/`）経由にできる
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
node test/smoke.mjs     # 2人入室〜釣り一連〜船/島〜Discordログイン（未設定/ダミー設定）を検証
```

テスト用にアタリ時間を短縮する環境変数（Lure短縮前の基準値）：
`FISHING_BITE_MIN_MS` / `FISHING_BITE_MAX_MS`（デフォルト 2500〜7000ms）。
航海時間を短縮する `FISHING_BOAT_SPEED_MULT`（デフォルト1）もある

## Renderデプロイ

`render.yaml` 同梱（サービス名 `yorimichi-fishing`、freeプラン、
healthCheckPath `/api/health`、autoDeploy有効）。

1. このフォルダをGitHubリポジトリにpush
2. Renderで「New + → Blueprint」からリポジトリを選択（またはWeb Serviceを手動作成し
   Build Command `npm install` / Start Command `npm start`）
3. デプロイ完了後、発行されたURLを共有すれば誰でも入れる

注意：無料プランは無アクセスでスリープし、初回アクセスに数十秒かかることがある。
プレイヤー状態はメモリ上のみで、再起動すると全員退室扱いになる（コイン・レベル・竿・バッグ・図鑑は端末側に残る）。
