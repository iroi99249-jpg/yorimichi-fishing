'use strict';
// よりみち釣り桟橋 — Webマルチプレイ3D釣りゲーム サーバー（依存ゼロ Node.js）
// 全員が同じ海に入り、3つの島を船で行き来して釣る。魚の抽選はサーバー権威。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const MAX_PLAYERS = 30;
// 管理者専用スペクテーターモードを使えるDiscord ID（セッションで判定）
const ADMIN_DISCORD_ID = '1113729501692698644';
// ================= ルミ版モード（新世界） =================
// FISHING_MODE=lumi のときだけ、Discord新世界（通貨ルミ）専用の
// 別サーバーとして動く。未設定／その他は従来コイン版で完全同一挙動。
// ルミ版はよりみち島1島だけ・船／ポータル／深海／巨大魚／水中
// エンチャント／オート釣りなし・金額はルミ規模へ圧縮する。
// コイン同期プロトコル（/api/coin-sync/*）はそのまま使い、Bot側が
// currency:"lumi" でルミ残高へ適用する（金額がルミ規模になるだけ）。
// ワンタイムリンクの署名ペイロードに "w2": true があるセッション
// だけ入室できる（Botが新世界メンバー確認済みの場合のみ付ける）。
// セーブ等の保存先は Turso テーブル名／メモリキーへ lumi_ を付けて
// コイン版と分離する（コイン版は従来テーブル名のまま）。
const LUMI_MODE = (process.env.FISHING_MODE || '').trim() === 'lumi';
const FISHING_MODE = LUMI_MODE ? 'lumi' : 'coin';
const CURRENCY_NAME = LUMI_MODE ? 'ルミ' : 'コイン';
const TABLE_PREFIX = LUMI_MODE ? 'lumi_' : '';
// ルミ版はよりみち島を元の大きさ（約3倍配置の1/3）へ縮小する。
// LAYOUT_K は現行3倍配置に対する倍率（コイン版は1で完全同一）。
// サーバー・クライアント・管理画面で同一定義。オブジェクト自体の
// 大きさ（建物・木・障害物半径・地形の高さ）は変えず配置だけ縮める。
const LAYOUT_K = LUMI_MODE ? 1 / 3 : 1;
const tableName = (name) => TABLE_PREFIX + name;
// メモリストア（テスト専用）のキー分離。ルミ版では内部キーが
// lumi_<id> になり、列挙時は元のキーへ戻して返す。コイン版は素通し。
class PrefixedMap extends Map {
  _k(key) { return typeof key === 'string' ? TABLE_PREFIX + key : key; }
  _u(key) {
    return (typeof key === 'string' && TABLE_PREFIX
      && key.startsWith(TABLE_PREFIX)) ? key.slice(TABLE_PREFIX.length) : key;
  }
  get(key) { return super.get(this._k(key)); }
  set(key, value) { return super.set(this._k(key), value); }
  has(key) { return super.has(this._k(key)); }
  delete(key) { return super.delete(this._k(key)); }
  *entries() { for (const [k, v] of super.entries()) yield [this._u(k), v]; }
  *keys() { for (const k of super.keys()) yield this._u(k); }
  [Symbol.iterator]() { return this.entries(); }
}
class PrefixedSet extends Set {
  _k(key) { return typeof key === 'string' ? TABLE_PREFIX + key : key; }
  add(key) { return super.add(this._k(key)); }
  has(key) { return super.has(this._k(key)); }
  delete(key) { return super.delete(this._k(key)); }
}
// ================= ワールド定義（島・魚。データ駆動） =================
// 島と魚の定義はサーバーが正本として持ち、GET /api/world とSSEの
// snapshot／worldイベントでクライアントへ配る。クライアントは受け取った
// 定義から島・商人・図鑑・魚モデルを組み立てる。
// 管理者は追加API（/api/admin/world/*）で島・魚をリアルタイムに追加・削除
// でき、プレイ中の全クライアントへSSEで即時配信される（再起動・再読み込み
// 不要）。追加分はTurso（fishing_world_defs）に保存され再起動後も残る。
// 各島は同じローカル配置（桟橋が北=-z側、広場が南）の平行移動で、
// テーマ色・商人・魚・必要レベルだけが違う。船着き場は桟橋の東端。
const RARITIES = ['コモン', 'アンコモン', 'レア', 'エピック', 'レジェンダリー', 'ミシック', 'シークレット'];
const FISH_MODELS = ['fish', 'flat', 'long', 'squid', 'octopus', 'crab', 'boot', 'bear', 'angler', 'round'];
// 魚定義: value=基本価格 / weight=出現重み / minCm・maxCm=サイズ範囲 /
// weightCoef: 重さkg = 係数 × (size/100)^3（タイ45cm≈1.5kg、マグロ150cm≈54kg）
// color/model はクライアントの魚モデル用。
function fishDef(name, value, weight, minCm, maxCm, rarity, weightCoef, color, model) {
  return { name, value, weight, minCm, maxCm, rarity, weightCoef, color, model: model || 'fish' };
}
const BUILTIN_ISLANDS = [
  {
    id: 'home', name: 'よりみち島', icon: '🏝', ox: 0, oz: 0, requiredLevel: 1,
    merchant: '商人まる', merchantColor: '#2f7d6b', merchantHat: '#ffd166',
    desc: 'はじまりの島。木の竿・竹の竿が買える',
    shop: { rods: ['wood', 'bamboo'], baits: ['worm', 'shrimp'], boats: ['woodboat'] },
    theme: {
      sand: '#e8d9a0', grass: '#69b96b', path: '#d9c9a3', pierWood: '#9a6b42', pierDark: '#77522f',
      leaves: ['#4e9e57', '#5da85f', '#74c476'], leafEmissive: '#000000',
      lamp: '#ffe9a8', stallRoofs: ['#55d6f5', '#ff8fa3'], stallLabels: ['魚買取・釣り具', 'たい焼き'],
      flowers: ['#ff8fa3', '#ffd166', '#ffffff', '#b197fc'], rock: '#9aa5ad', glow: false,
    },
    // よりみち島の基本魚は既存Discord釣りと同一テーブル＋追加4種
    fish: [
      fishDef('長靴', 5, 8, 20, 30, 'コモン', 8, '#3f6b4f', 'boot'),
      fishDef('コハダ', 12, 10, 8, 15, 'コモン', 12, '#c8d4dc'),
      fishDef('イワシ', 15, 22, 10, 20, 'コモン', 14, '#b8c9d4'),
      fishDef('アジ', 20, 20, 15, 30, 'コモン', 14, '#8fb6c9'),
      fishDef('サバ', 25, 16, 20, 40, 'アンコモン', 15, '#4d7fa8'),
      fishDef('サンマ', 32, 8, 25, 35, 'アンコモン', 12, '#7d94a8', 'long'),
      fishDef('イカ', 40, 10, 20, 45, 'アンコモン', 10, '#f2c4ce', 'squid'),
      fishDef('カニ', 60, 8, 10, 25, 'アンコモン', 45, '#e0503c', 'crab'),
      fishDef('フグ', 70, 6, 20, 40, 'レア', 13, '#f2d16b', 'round'),
      fishDef('スズキ', 75, 4, 40, 70, 'レア', 15, '#9ab8c4'),
      fishDef('タイ', 90, 5, 30, 60, 'レア', 16, '#f28ba8'),
      fishDef('ヒラメ', 100, 3, 40, 80, 'レア', 16, '#c9b18a', 'flat'),
      fishDef('タコ', 120, 1.5, 30, 70, 'エピック', 16, '#d96a8a', 'octopus'),
      fishDef('ブリ', 180, 1.2, 60, 100, 'エピック', 16, '#5a8ab0'),
      fishDef('マグロ', 350, 0.4, 100, 200, 'レジェンダリー', 16, '#2c5f8a'),
      fishDef('金の魚', 1000, 0.08, 20, 30, 'ミシック', 14, '#ffc93c'),
      fishDef('伝説のクマ魚', 5000, 0.02, 50, 50, 'シークレット', 20, '#9a6b42', 'bear'),
    ],
  },
  {
    id: 'yunagi', name: '夕凪島', icon: '🌇', ox: 325, oz: 0, requiredLevel: 3,
    merchant: '商人ゆう', merchantColor: '#b3543f', merchantHat: '#ffd166',
    desc: '夕焼け色の島。カーボン竿・夕凪の竿・水色の竿と高めの魚（Lv3〜）',
    shop: { rods: ['carbon', 'yunagi', 'sky'], baits: ['worm', 'shrimp', 'ami'], boats: ['woodboat', 'motor'] },
    theme: {
      sand: '#f2c894', grass: '#7fb069', path: '#e8b98a', pierWood: '#a9744f', pierDark: '#7d4f30',
      leaves: ['#e8875a', '#f2a65a', '#d96c4f'], leafEmissive: '#000000',
      lamp: '#ffc98a', stallRoofs: ['#f28c5a', '#d96a8a'], stallLabels: ['魚買取・釣り具', '夕焼け団子'],
      flowers: ['#ffb26b', '#ff8fa3', '#fff3b0', '#f28c5a'], rock: '#a89890', glow: false,
    },
    fish: [
      fishDef('カサゴ', 30, 22, 15, 30, 'アンコモン', 15, '#c95a4a'),
      fishDef('メバル', 38, 19, 15, 28, 'アンコモン', 14, '#8a6b4a'),
      fishDef('ホウボウ', 45, 10, 20, 35, 'アンコモン', 14, '#c96a5a'),
      fishDef('アカハタ', 55, 14, 25, 45, 'レア', 16, '#e0704a'),
      fishDef('シマアジ', 85, 10, 25, 50, 'レア', 15, '#a8c8d8'),
      fishDef('イサキ', 95, 5, 25, 45, 'レア', 15, '#b8a86a'),
      fishDef('アオリイカ', 120, 7, 25, 50, 'エピック', 10, '#f2e3c2', 'squid'),
      fishDef('カンパチ', 170, 4.5, 50, 90, 'エピック', 16, '#7fa8b8'),
      fishDef('キンメダイ', 260, 2, 30, 50, 'レジェンダリー', 15, '#e0503c'),
      fishDef('クエ', 320, 1, 60, 120, 'レジェンダリー', 18, '#6b7a5a'),
      fishDef('夕凪タイ', 600, 0.5, 40, 70, 'ミシック', 16, '#f28c5a'),
    ],
  },
  {
    id: 'hoshikuzu', name: '星屑島', icon: '✨', ox: -225, oz: -300, requiredLevel: 6,
    merchant: '商人ほし', merchantColor: '#3a3f7d', merchantHat: '#9fe8ff',
    desc: '夜っぽい深海の島。伝説のクマ竿・星屑の竿と深海の魚（Lv6〜）',
    shop: { rods: ['kuma', 'stardust'], baits: ['squid', 'plankton'], boats: ['motor', 'staryacht'] },
    theme: {
      sand: '#8d99c4', grass: '#2e4a6b', path: '#5a6b9a', pierWood: '#5a4a6b', pierDark: '#3d3350',
      leaves: ['#2a6b8a', '#3a5a9a', '#6b4a9a'], leafEmissive: '#14405e',
      lamp: '#9fe8ff', stallRoofs: ['#6b4a9a', '#2a8ab8'], stallLabels: ['魚買取・釣り具', '星屑飴'],
      flowers: ['#9fe8ff', '#b197fc', '#ffffff', '#74c0fc'], rock: '#6b7a9a', glow: true,
    },
    fish: [
      fishDef('メンダコ', 40, 20, 15, 25, 'アンコモン', 10, '#f2a65a', 'octopus'),
      fishDef('ハダカイワシ', 50, 10, 10, 20, 'アンコモン', 12, '#8ab8d8'),
      fishDef('アンコウ', 60, 16, 40, 80, 'レア', 18, '#6b5a7d', 'angler'),
      fishDef('デメニギス', 95, 12, 15, 25, 'エピック', 12, '#9fe8ff'),
      fishDef('チョウチンアンコウ', 140, 5, 30, 60, 'エピック', 16, '#7d5a8a', 'angler'),
      fishDef('リュウグウノツカイ', 170, 7, 150, 300, 'エピック', 5, '#d8dee8', 'long'),
      fishDef('ダイオウイカ', 300, 4, 200, 350, 'レジェンダリー', 6, '#b3546b', 'squid'),
      fishDef('ミツクリザメ', 420, 1.2, 150, 250, 'ミシック', 10, '#c4a8b8'),
      fishDef('シーラカンス', 480, 2, 120, 180, 'ミシック', 16, '#3a5a7d'),
      fishDef('星屑クマ魚', 3500, 0.15, 50, 50, 'シークレット', 20, '#6b5a9a', 'bear'),
    ],
  },
  {
    id: 'sango', name: '珊瑚島', icon: '🪸', ox: 350, oz: -362.5, requiredLevel: 8,
    merchant: '商人らら', merchantColor: '#e05a7d', merchantHat: '#ffffff',
    desc: '珊瑚礁の南国島。珊瑚の竿と高値の熱帯魚が釣れる（Lv8〜）',
    shop: { rods: ['sky', 'coral', 'kuma'], baits: ['shrimp', 'squid', 'coralshrimp'], boats: ['motor', 'coralcat', 'jet'] },
    theme: {
      sand: '#f7e3b0', grass: '#3fae8a', path: '#f2d8a0', pierWood: '#b08355', pierDark: '#8a6238',
      leaves: ['#2fbf8f', '#ff8fa3', '#3fae8a'], leafEmissive: '#000000',
      lamp: '#ffe9a8', stallRoofs: ['#ff8fa3', '#55d6f5'], stallLabels: ['魚買取・釣り具', '珊瑚ソーダ'],
      flowers: ['#ff8fa3', '#ffb26b', '#ffffff', '#f783ac'], rock: '#d98a9a', glow: false,
    },
    fish: [
      fishDef('ルリスズメダイ', 60, 20, 5, 12, 'アンコモン', 14, '#3a7bd8'),
      fishDef('クマノミ', 75, 16, 6, 12, 'レア', 14, '#f28c3a'),
      fishDef('ナンヨウハギ', 120, 12, 15, 30, 'レア', 14, '#2a5ad8'),
      fishDef('ハタタテダイ', 165, 9, 15, 25, 'エピック', 12, '#f2f2f2', 'flat'),
      fishDef('ブダイ', 215, 6, 30, 50, 'エピック', 16, '#3ab8a0'),
      fishDef('ロウニンアジ', 320, 3.5, 60, 110, 'レジェンダリー', 16, '#8ab8c4'),
      fishDef('ナポレオンフィッシュ', 620, 1.5, 80, 150, 'ミシック', 18, '#5ab87a'),
      fishDef('珊瑚クマ魚', 7000, 0.1, 50, 50, 'シークレット', 20, '#e05a7d', 'bear'),
    ],
  },
  {
    id: 'kazan', name: '火山島', icon: '🌋', ox: -387.5, oz: 225, requiredLevel: 12,
    merchant: '商人ほむら', merchantColor: '#b83a2f', merchantHat: '#ffd166',
    desc: '溶岩の島。火山の竿と伝説級の深海魚が眠る（Lv12〜）',
    shop: { rods: ['kuma', 'volcano'], baits: ['squid', 'lavaworm'], boats: ['jet', 'lavajet'] },
    theme: {
      sand: '#6b5a52', grass: '#4a3a34', path: '#8a6a52', pierWood: '#5a4232', pierDark: '#3d2c20',
      leaves: ['#b84a2f', '#e0703a', '#8a3a2f'], leafEmissive: '#3d1408',
      lamp: '#ffa94d', stallRoofs: ['#e0503c', '#3d3350'], stallLabels: ['魚買取・釣り具', '溶岩焼き芋'],
      flowers: ['#ffa94d', '#e0503c', '#ffd166', '#ff8fa3'], rock: '#4a3a34', glow: true,
    },
    fish: [
      fishDef('火山エビ', 80, 20, 10, 20, 'アンコモン', 20, '#e0703a', 'crab'),
      fishDef('アカマンボウ', 120, 15, 50, 90, 'レア', 14, '#c94a4a', 'round'),
      fishDef('バラムツ', 180, 11, 80, 140, 'エピック', 12, '#5a4a6b', 'long'),
      fishDef('オニキンメ', 260, 8, 40, 70, 'エピック', 16, '#d83a3a'),
      fishDef('ヨロイザメ', 380, 5, 80, 130, 'レジェンダリー', 12, '#7d6b5a'),
      fishDef('ラブカ', 650, 2.5, 120, 200, 'ミシック', 10, '#8a6b7d', 'long'),
      fishDef('メガマウス', 1200, 0.8, 300, 500, 'ミシック', 14, '#6b7d8a'),
      fishDef('火山クマ魚', 12000, 0.08, 50, 50, 'シークレット', 20, '#b83a2f', 'bear'),
    ],
  },
  {
    id: 'yuki', name: '雪原島', icon: '❄️', ox: 25, oz: -537.5, requiredLevel: 15,
    merchant: '商人ゆき', merchantColor: '#5a8ab8', merchantHat: '#ffffff',
    desc: '雪と氷の島。氷の竿と北の海の魚（Lv15〜）',
    shop: { rods: ['volcano', 'ice'], baits: ['lavaworm', 'yukimushi'], boats: ['lavajet', 'iceboat'] },
    theme: {
      sand: '#eef4f8', grass: '#cfe4ee', path: '#dfeaf2', pierWood: '#7d8a96', pierDark: '#5a6874',
      leaves: ['#dceef8', '#b8d8ea', '#8ab8d8'], leafEmissive: '#10283a',
      lamp: '#cfefff', stallRoofs: ['#5a8ab8', '#9fd8f2'], stallLabels: ['魚買取・釣り具', '雪見だいふく'],
      flowers: ['#ffffff', '#cfefff', '#ffd6e8', '#9fd8f2'], rock: '#aebfc9', glow: true,
    },
    fish: [
      fishDef('ホッケ', 110, 20, 25, 45, 'レア', 14, '#7d94a8'),
      fishDef('ニシン', 160, 15, 20, 35, 'レア', 13, '#a8c4d8'),
      fishDef('タラ', 240, 11, 40, 80, 'エピック', 15, '#8a9a7d'),
      fishDef('カレイ', 340, 8, 30, 60, 'エピック', 15, '#b8a888', 'flat'),
      fishDef('ホタテ', 500, 5, 10, 20, 'レジェンダリー', 40, '#f2e3c2', 'crab'),
      fishDef('ズワイガニ', 850, 2.5, 20, 40, 'ミシック', 30, '#e0703a', 'crab'),
      fishDef('オヒョウ', 1600, 0.8, 100, 200, 'ミシック', 16, '#6b7d6b', 'flat'),
      fishDef('雪クマ魚', 18000, 0.08, 50, 50, 'シークレット', 20, '#eef4f8', 'bear'),
    ],
  },
  {
    id: 'sakura', name: '桜島', icon: '🌸', ox: 675, oz: -100, requiredLevel: 18,
    merchant: '商人さくら', merchantColor: '#d86a9a', merchantHat: '#ffe3ee',
    desc: '桜色の島。桜の竿と高級魚（Lv18〜）',
    shop: { rods: ['ice', 'sakura'], baits: ['yukimushi', 'sakuraebi'], boats: ['iceboat'] },
    theme: {
      sand: '#f7e8d8', grass: '#8fce7a', path: '#f2dcc8', pierWood: '#a97d5a', pierDark: '#7d5a3d',
      leaves: ['#ffb7d5', '#ff8fb8', '#ffd6e8'], leafEmissive: '#3a1024',
      lamp: '#ffd6e8', stallRoofs: ['#ff8fb8', '#ffd166'], stallLabels: ['魚買取・釣り具', '桜餅'],
      flowers: ['#ffb7d5', '#ffffff', '#ff8fb8', '#ffd166'], rock: '#b8a0a8', glow: false,
    },
    fish: [
      fishDef('サクラマス', 140, 20, 30, 60, 'レア', 14, '#f2b8c9'),
      fishDef('アマダイ', 200, 15, 25, 50, 'エピック', 15, '#e8a8a0'),
      fishDef('イトヨリ', 300, 11, 25, 45, 'エピック', 13, '#f2c98a'),
      fishDef('マダイ', 430, 8, 30, 70, 'レジェンダリー', 16, '#e86a7d'),
      fishDef('ノドグロ', 640, 5, 25, 45, 'レジェンダリー', 15, '#8a4a5a'),
      fishDef('アラ', 1100, 2.5, 60, 110, 'ミシック', 17, '#a87d5a'),
      fishDef('イシダイ', 2100, 0.8, 40, 80, 'ミシック', 16, '#5a6b7d'),
      fishDef('桜クマ魚', 26000, 0.08, 50, 50, 'シークレット', 20, '#ff8fb8', 'bear'),
    ],
  },
  {
    id: 'kinoko', name: 'きのこ島', icon: '🍄', ox: 625, oz: 337.5, requiredLevel: 22,
    merchant: '商人きのこ', merchantColor: '#a8543a', merchantHat: '#f2e3c2',
    desc: 'きのこだらけの島。深海の高級魚と雷艇（Lv22〜）',
    shop: { rods: ['sakura'], baits: ['sakuraebi'], boats: ['iceboat', 'raiboat'] },
    theme: {
      sand: '#e8d3a8', grass: '#6fae5a', path: '#d8c298', pierWood: '#8a6238', pierDark: '#65461f',
      leaves: ['#c95a3a', '#e8875a', '#7fb069'], leafEmissive: '#000000',
      lamp: '#ffe9a8', stallRoofs: ['#c95a3a', '#f2e3c2'], stallLabels: ['魚買取・釣り具', 'きのこ汁'],
      flowers: ['#e8875a', '#ffd166', '#ffffff', '#c95a3a'], rock: '#9a8a7a', glow: false,
    },
    fish: [
      fishDef('ムツ', 180, 20, 30, 60, 'エピック', 15, '#6b5a7d'),
      fishDef('キンキ', 260, 15, 20, 40, 'エピック', 15, '#e0503c'),
      fishDef('メヌケ', 390, 11, 30, 60, 'レジェンダリー', 16, '#c94a4a'),
      fishDef('アブラボウズ', 560, 8, 80, 140, 'レジェンダリー', 14, '#7d6b8a'),
      fishDef('ミナミマグロ', 840, 5, 100, 180, 'ミシック', 16, '#2c4a7d'),
      fishDef('クロマグロ', 1450, 2.5, 150, 250, 'ミシック', 16, '#1f3a5e'),
      fishDef('オオカミウオ', 2800, 0.8, 80, 140, 'ミシック', 17, '#6b7d5a'),
      fishDef('きのこクマ魚', 38000, 0.08, 50, 50, 'シークレット', 20, '#c95a3a', 'bear'),
    ],
  },
  {
    id: 'rai', name: '雷島', icon: '⚡', ox: -100, oz: 537.5, requiredLevel: 26,
    merchant: '商人らい', merchantColor: '#4a4a8a', merchantHat: '#ffd166',
    desc: '雷鳴の島。電気を帯びた魚と竜の竿（Lv26〜）',
    shop: { rods: ['sakura', 'ryu'], baits: ['sakuraebi', 'ryubait'], boats: ['raiboat'] },
    theme: {
      sand: '#8a8a9a', grass: '#3d4a6b', path: '#6b6b7d', pierWood: '#4a4258', pierDark: '#332c40',
      leaves: ['#3a5a8a', '#5a7db8', '#ffd166'], leafEmissive: '#2a2408',
      lamp: '#ffe95a', stallRoofs: ['#ffd166', '#3a3f7d'], stallLabels: ['魚買取・釣り具', '雷おこし'],
      flowers: ['#ffd166', '#ffffff', '#9fe8ff', '#ffe95a'], rock: '#5a5a6b', glow: true,
    },
    fish: [
      fishDef('デンキウナギ', 230, 20, 100, 200, 'エピック', 8, '#d8c94a', 'long'),
      fishDef('シビレエイ', 340, 15, 40, 80, 'エピック', 14, '#8a7d5a', 'flat'),
      fishDef('デンキナマズ', 510, 11, 40, 80, 'レジェンダリー', 13, '#6b6b4a', 'long'),
      fishDef('イタチザメ', 730, 8, 200, 350, 'レジェンダリー', 12, '#7d8a96'),
      fishDef('ジンベエザメ', 1100, 5, 400, 700, 'ミシック', 14, '#5a7d9a'),
      fishDef('ホホジロザメ', 1900, 2.5, 300, 500, 'ミシック', 13, '#9ab0bc'),
      fishDef('シロワニ', 3700, 0.8, 200, 320, 'ミシック', 12, '#a89a8a'),
      fishDef('雷クマ魚', 55000, 0.08, 50, 50, 'シークレット', 20, '#ffd166', 'bear'),
    ],
  },
  {
    id: 'ryu', name: '竜島', icon: '🐉', ox: -712.5, oz: -150, requiredLevel: 30,
    merchant: '商人りゅう', merchantColor: '#2f7d5a', merchantHat: '#ffd166',
    desc: '竜の棲む最果ての島。伝説級の魚と竜船（Lv30〜）',
    shop: { rods: ['ryu'], baits: ['ryubait'], boats: ['raiboat', 'ryuboat'] },
    theme: {
      sand: '#d8cfa8', grass: '#2f8a6b', path: '#c9bc96', pierWood: '#6b4a32', pierDark: '#4a3220',
      leaves: ['#2fbf8f', '#1f8a6b', '#ffd166'], leafEmissive: '#0a2e22',
      lamp: '#a8ffd8', stallRoofs: ['#2f8a6b', '#ffd166'], stallLabels: ['魚買取・釣り具', '竜の団子'],
      flowers: ['#a8ffd8', '#ffd166', '#ffffff', '#ff8fa3'], rock: '#5a6b62', glow: true,
    },
    fish: [
      fishDef('タツノオトシゴ', 300, 20, 10, 20, 'エピック', 10, '#d8b85a'),
      fishDef('ウミヘビ', 450, 15, 80, 150, 'レジェンダリー', 8, '#7d9a5a', 'long'),
      fishDef('ダイオウグソクムシ', 670, 11, 30, 50, 'レジェンダリー', 25, '#9a8a7d', 'crab'),
      fishDef('フリソデウオ', 960, 8, 60, 110, 'ミシック', 10, '#8ab8d8', 'long'),
      fishDef('ユメナマコ', 1450, 5, 20, 40, 'ミシック', 20, '#c98ab8', 'round'),
      fishDef('ヨロイイソギンチャクエビ', 2500, 2.5, 5, 10, 'ミシック', 15, '#f2e3c2', 'crab'),
      fishDef('リュウグウクマ魚', 5000, 0.8, 50, 50, 'シークレット', 20, '#2fbf8f', 'bear'),
      fishDef('竜クマ魚', 80000, 0.08, 50, 50, 'シークレット', 20, '#1f8a6b', 'bear'),
    ],
  },
  // ---- 第2章の6島（解放条件つき・ポータル島）。通常の海（SEA_BOUNDS）の
  // 外（南のポータル海域 z=1800）に置くので船では到達できず、解放後に
  // よりみち島広場のポータルから移動する。解放前は釣り・ショップ不可。
  // 解放条件の判定はサーバー記録
  // （釣果統計・クエスト達成数）で行い、セーブ申告だけでは解放できない。
  // 解放レベルは必要レベルより2〜3低くしてあるので、解放直後は
  // 既存の「レベル不足でも投げられるがゲージが遅い」仕様がそのまま効く。
  // 期待値（Luck0・二重変異込み）は竜島約1,246の先として段階的に上げ、
  // 最終の天空島でも約2,532コイン/匹に抑えている。
  {
    id: 'shonyu', name: '鍾乳島', icon: '🦇', ox: -1000, oz: 1800, portal: true, requiredLevel: 32,
    merchant: '商人つらら', merchantColor: '#2a6b7d', merchantHat: '#cfefff',
    desc: '洞窟と地下湖の島。鍾乳の竿と地底の魚（Lv32〜・解放条件あり）',
    pondLabel: '地下湖',
    unlock: [
      { type: 'level', need: 30 },
      { type: 'quests', need: 5 },
      { type: 'totalCatches', need: 300 },
    ],
    shop: { rods: ['ryu', 'shonyu'], baits: ['ryubait', 'cavebait'], boats: ['ryuboat', 'caveboat'] },
    theme: {
      sand: '#8a94a0', grass: '#2e4a52', path: '#6b7d84', pierWood: '#4a4238', pierDark: '#332c24',
      leaves: ['#2a6b7d', '#3a8a9a', '#63e6be'], leafEmissive: '#0a2e3a',
      lamp: '#9fe8ff', stallRoofs: ['#2a6b7d', '#63e6be'], stallLabels: ['魚買取・釣り具', '鍾乳飴'],
      flowers: ['#9fe8ff', '#63e6be', '#ffffff', '#b197fc'], rock: '#4a5a62', glow: true,
    },
    fish: [
      fishDef('鍾乳エビ', 370, 20, 10, 22, 'エピック', 20, '#9fd8e8', 'crab'),
      fishDef('洞窟ハゼ', 560, 15, 12, 26, 'レジェンダリー', 13, '#7da8b8'),
      fishDef('鍾乳ウナギ', 830, 11, 70, 140, 'レジェンダリー', 8, '#cfe8f2', 'long'),
      fishDef('洞窟タコ', 1200, 8, 40, 90, 'ミシック', 16, '#6b7db8', 'octopus'),
      fishDef('鍾乳イカ', 1820, 5, 60, 120, 'ミシック', 9, '#a8e6f5', 'squid'),
      fishDef('地底ザメ', 3100, 2.5, 180, 320, 'ミシック', 12, '#4a6b7d'),
      fishDef('鍾乳クマ魚', 98000, 0.08, 50, 50, 'シークレット', 20, '#63e6be', 'bear'),
    ],
  },
  {
    id: 'sakyu', name: '砂丘島', icon: '🏜', ox: -600, oz: 1800, portal: true, requiredLevel: 34,
    merchant: '商人サハラ', merchantColor: '#c98a3a', merchantHat: '#f2e3c2',
    desc: '砂漠とオアシスの島。熱砂の魚が釣れる（Lv34〜・解放条件あり）',
    pondLabel: 'オアシス',
    unlock: [
      { type: 'level', need: 32 },
      { type: 'dexSpecies', need: 60 },
      { type: 'mutantCatches', need: 30 },
    ],
    shop: { rods: ['shonyu'], baits: ['cavebait'], boats: ['ryuboat', 'caveboat'] },
    theme: {
      sand: '#f2d894', grass: '#d8b86b', path: '#e8cc96', pierWood: '#a97d4a', pierDark: '#7d5a32',
      leaves: ['#7fb069', '#a8c46b', '#e8c96b'], leafEmissive: '#000000',
      lamp: '#ffe9a8', stallRoofs: ['#e8875a', '#c98a3a'], stallLabels: ['魚買取・釣り具', '砂漠プリン'],
      flowers: ['#ffb26b', '#ff8fa3', '#ffffff', '#ffd166'], rock: '#c4a06b', glow: false,
    },
    fish: [
      fishDef('オアシスエビ', 400, 20, 10, 22, 'エピック', 20, '#f2b86b', 'crab'),
      fishDef('砂ハゼ', 600, 15, 12, 28, 'レジェンダリー', 13, '#d8b86b'),
      fishDef('熱砂タイ', 900, 11, 35, 75, 'レジェンダリー', 16, '#e8875a'),
      fishDef('砂丘イカ', 1300, 8, 50, 110, 'ミシック', 9, '#f2d8a8', 'squid'),
      fishDef('ミラージュクラゲ', 2000, 5, 30, 80, 'ミシック', 8, '#ffe3b0', 'round'),
      fishDef('砂漠ザメ', 3400, 2.5, 190, 340, 'ミシック', 12, '#b88a5a'),
      fishDef('砂丘クマ魚', 105000, 0.08, 50, 50, 'シークレット', 20, '#e8c96b', 'bear'),
    ],
  },
  {
    id: 'momiji', name: '紅葉島', icon: '🍁', ox: -200, oz: 1800, portal: true, requiredLevel: 36,
    merchant: '商人かえで', merchantColor: '#b83a2f', merchantHat: '#ffd166',
    desc: '紅葉の島。紅葉の竿と秋の魚（Lv36〜・解放条件あり）',
    pondLabel: '紅葉池',
    unlock: [
      { type: 'level', need: 34 },
      { type: 'quests', need: 15 },
      { type: 'islandCatches', islandId: 'shonyu', need: 30 },
    ],
    shop: { rods: ['shonyu', 'momiji'], baits: ['cavebait'], boats: ['caveboat'] },
    theme: {
      sand: '#e8d3a8', grass: '#8a9a4a', path: '#d8bc96', pierWood: '#8a5a3a', pierDark: '#65401f',
      leaves: ['#d83a2f', '#e8873a', '#f2b84a'], leafEmissive: '#2e0f08',
      lamp: '#ffd9a0', stallRoofs: ['#d83a2f', '#f2b84a'], stallLabels: ['魚買取・釣り具', 'もみじ饅頭'],
      flowers: ['#ff8a5a', '#ffd166', '#ffffff', '#d83a2f'], rock: '#8a7a6b', glow: false,
    },
    fish: [
      fishDef('紅葉エビ', 440, 20, 10, 24, 'エピック', 20, '#e0703a', 'crab'),
      fishDef('紅葉タイ', 660, 15, 35, 80, 'レジェンダリー', 16, '#d85a4a'),
      fishDef('紅葉サバ', 980, 11, 30, 65, 'レジェンダリー', 15, '#c96a3a'),
      fishDef('秋イカ', 1400, 8, 50, 115, 'ミシック', 9, '#f2a65a', 'squid'),
      fishDef('紅葉カニ', 2150, 5, 20, 45, 'ミシック', 30, '#b83a2f', 'crab'),
      fishDef('秋マグロ', 3600, 2.5, 140, 260, 'ミシック', 16, '#8a4a3a'),
      fishDef('もみじクマ魚', 6000, 0.8, 50, 50, 'シークレット', 20, '#e8873a', 'bear'),
      fishDef('紅葉クマ魚', 115000, 0.08, 50, 50, 'シークレット', 20, '#d83a2f', 'bear'),
    ],
  },
  {
    id: 'kyokko', name: '極光島', icon: '🌌', ox: 200, oz: 1800, portal: true, requiredLevel: 38,
    merchant: '商人オーロラ', merchantColor: '#2a5a8a', merchantHat: '#63e6be',
    desc: 'オーロラと氷河の島。極光プランクトンと氷河の魚（Lv38〜・解放条件あり）',
    pondLabel: '氷河湖',
    unlock: [
      { type: 'level', need: 36 },
      { type: 'dexSpecies', need: 90 },
      { type: 'mutantCatches', need: 80 },
    ],
    shop: { rods: ['momiji'], baits: ['cavebait', 'aurorabait'], boats: ['caveboat'] },
    theme: {
      sand: '#dfeaf2', grass: '#3a6b7d', path: '#b8ccd8', pierWood: '#5a6b7d', pierDark: '#3d4a58',
      leaves: ['#2a8a7d', '#63e6be', '#3a5a9a'], leafEmissive: '#0a2e2a',
      lamp: '#63ffd8', stallRoofs: ['#2a8a7d', '#6b4a9a'], stallLabels: ['魚買取・釣り具', '極光ソーダ'],
      flowers: ['#63e6be', '#9fe8ff', '#ffffff', '#b197fc'], rock: '#7d94a8', glow: true,
    },
    fish: [
      fishDef('極光エビ', 490, 20, 10, 24, 'エピック', 20, '#63e6be', 'crab'),
      fishDef('オーロラタイ', 730, 15, 35, 85, 'レジェンダリー', 16, '#5ad8b8'),
      fishDef('氷河イカ', 1080, 11, 60, 130, 'レジェンダリー', 9, '#cfefff', 'squid'),
      fishDef('極光クラゲ', 1550, 8, 35, 90, 'ミシック', 8, '#8affd8', 'round'),
      fishDef('オーロラザメ', 2400, 5, 200, 360, 'ミシック', 12, '#3a8ab8'),
      fishDef('極光クジラ', 4000, 2.5, 500, 900, 'ミシック', 14, '#2a6b9a'),
      fishDef('オーロラクマ魚', 6800, 0.8, 50, 50, 'シークレット', 20, '#63ffd8', 'bear'),
      fishDef('極光クマ魚', 130000, 0.08, 50, 50, 'シークレット', 20, '#2a8a7d', 'bear'),
    ],
  },
  {
    id: 'iseki', name: '遺跡島', icon: '🏛', ox: 600, oz: 1800, portal: true, requiredLevel: 41,
    merchant: '商人ルイン', merchantColor: '#8a7a4a', merchantHat: '#f2e3c2',
    desc: '古代遺跡の島。天空艇と古代の魚（Lv41〜・解放条件あり）',
    pondLabel: '遺跡の泉',
    unlock: [
      { type: 'level', need: 38 },
      { type: 'islandDex', islandId: 'ryu', need: 10 },
      { type: 'quests', need: 30 },
    ],
    shop: { rods: ['momiji'], baits: ['aurorabait'], boats: ['caveboat', 'tenkuboat'] },
    theme: {
      sand: '#e3d3a8', grass: '#7d9a5a', path: '#cfc09a', pierWood: '#8a7350', pierDark: '#655236',
      leaves: ['#6b9a4a', '#a8b86b', '#d8c98a'], leafEmissive: '#000000',
      lamp: '#ffe9a8', stallRoofs: ['#a8894a', '#7d9a5a'], stallLabels: ['魚買取・釣り具', '遺跡クッキー'],
      flowers: ['#ffd166', '#ffffff', '#ff8fa3', '#a8b86b'], rock: '#a89a7a', glow: false,
    },
    fish: [
      fishDef('遺跡エビ', 540, 20, 10, 25, 'エピック', 20, '#c9b86b', 'crab'),
      fishDef('古代タイ', 800, 15, 40, 90, 'レジェンダリー', 16, '#b8a86b'),
      fishDef('化石イカ', 1200, 11, 70, 150, 'レジェンダリー', 9, '#d8cfa8', 'squid'),
      fishDef('遺跡タコ', 1700, 8, 50, 110, 'ミシック', 16, '#9a8a6b', 'octopus'),
      fishDef('古代ザメ', 2650, 5, 220, 400, 'ミシック', 12, '#7d735a'),
      fishDef('古代クジラ', 4400, 2.5, 550, 1000, 'ミシック', 14, '#6b7d8a'),
      fishDef('遺跡クマ魚', 7500, 0.8, 50, 50, 'シークレット', 20, '#a8894a', 'bear'),
      fishDef('古代クマ魚', 145000, 0.08, 50, 50, 'シークレット', 20, '#8a7a4a', 'bear'),
    ],
  },
  {
    id: 'tenku', name: '天空島', icon: '☁️', ox: 1000, oz: 1800, portal: true, requiredLevel: 44,
    merchant: '商人そら', merchantColor: '#55a8d8', merchantHat: '#ffffff',
    desc: '雲の上の最終島。天空の竿と雲の魚（Lv44〜・解放条件あり）',
    pondLabel: '雲の池',
    unlock: [
      { type: 'level', need: 41 },
      { type: 'totalCatches', need: 1200 },
      { type: 'dexSpecies', need: 110 },
      { type: 'mutantCatches', need: 120 },
    ],
    shop: { rods: ['tenku'], baits: ['aurorabait', 'tenkubait'], boats: ['tenkuboat'] },
    theme: {
      sand: '#f4f8fb', grass: '#8fd8c9', path: '#e8f2f5', pierWood: '#a8b8c4', pierDark: '#7d94a8',
      leaves: ['#a8e6f5', '#ffffff', '#ffd6e8'], leafEmissive: '#1a3a4a',
      lamp: '#ffffff', stallRoofs: ['#55d6f5', '#ff8fa3'], stallLabels: ['魚買取・釣り具', '雲の綿菓子'],
      flowers: ['#ffffff', '#ffd6e8', '#9fe8ff', '#ffd166'], rock: '#c9d8e2', glow: true,
    },
    fish: [
      fishDef('雲エビ', 600, 20, 10, 25, 'エピック', 20, '#eaf6fb', 'crab'),
      fishDef('天空タイ', 890, 15, 40, 95, 'レジェンダリー', 16, '#a8d8f2'),
      fishDef('雲イカ', 1330, 11, 70, 160, 'レジェンダリー', 9, '#ffffff', 'squid'),
      fishDef('天空クラゲ', 1900, 8, 40, 100, 'ミシック', 8, '#ffd6e8', 'round'),
      fishDef('雲ザメ', 2950, 5, 240, 430, 'ミシック', 12, '#8ab8d8'),
      fishDef('天空クジラ', 4900, 2.5, 600, 1100, 'ミシック', 14, '#55a8d8'),
      fishDef('雲クマ魚', 8500, 0.8, 50, 50, 'シークレット', 20, '#ffffff', 'bear'),
      fishDef('天空クマ魚', 160000, 0.08, 50, 50, 'シークレット', 20, '#55d6f5', 'bear'),
    ],
  },
];
// ため池の魚（淡水魚）。島ごとに池の魚テーブルが違い、図鑑にも載る。
// 海の魚テーブル・期待値は従来通りで、池は海より少し控えめな稼ぎ。
const POND_FISH_BY_ISLAND = {
  home: [
    fishDef('フナ', 14, 24, 10, 25, 'コモン', 15, '#a89a6b'),
    fishDef('コイ', 25, 18, 25, 60, 'アンコモン', 16, '#8a7a5a'),
    fishDef('ナマズ', 38, 10, 30, 70, 'レア', 13, '#5a6b5a', 'long'),
    fishDef('ブラックバス', 61, 6, 25, 55, 'レア', 15, '#4a7a4a'),
    fishDef('ライギョ', 99, 2.5, 40, 90, 'エピック', 12, '#6b7a4a', 'long'),
    fishDef('錦鯉', 330, 0.6, 40, 80, 'ミシック', 16, '#f28c5a'),
  ],
  yunagi: [
    fishDef('アユ', 33, 22, 15, 30, 'アンコモン', 11, '#b8c8a8'),
    fishDef('ヘラブナ', 47, 16, 20, 40, 'レア', 15, '#9aa86b'),
    fishDef('夕凪コイ', 72, 11, 30, 70, 'エピック', 16, '#c98a5a'),
    fishDef('ラージバス', 121, 5, 35, 65, 'エピック', 15, '#3a6b4a'),
    fishDef('夕凪錦鯉', 495, 0.5, 45, 85, 'ミシック', 16, '#f2a65a'),
  ],
  hoshikuzu: [
    fishDef('星屑フナ', 38, 22, 12, 28, 'アンコモン', 15, '#8ab8d8'),
    fishDef('ヨシノボリ', 52, 15, 5, 12, 'レア', 14, '#7d9ab8'),
    fishDef('星屑コイ', 99, 10, 35, 80, 'エピック', 16, '#6b8ab8'),
    fishDef('銀ナマズ', 176, 4, 40, 90, 'レジェンダリー', 13, '#c8d4dc', 'long'),
    fishDef('星屑錦鯉', 990, 0.4, 50, 90, 'ミシック', 16, '#9fe8ff'),
  ],
  sango: [
    fishDef('珊瑚フナ', 50, 22, 12, 28, 'アンコモン', 15, '#f2a8b8'),
    fishDef('グッピー', 72, 15, 3, 6, 'レア', 14, '#ff8fa3'),
    fishDef('南国コイ', 121, 10, 35, 80, 'エピック', 16, '#e08a7d'),
    fishDef('珊瑚バス', 231, 4, 40, 75, 'レジェンダリー', 15, '#3ab8a0'),
    fishDef('珊瑚錦鯉', 1430, 0.35, 50, 95, 'ミシック', 16, '#ff8fa3'),
  ],
  kazan: [
    fishDef('温泉フナ', 77, 22, 15, 32, 'レア', 15, '#d8a86b'),
    fishDef('溶岩コイ', 209, 11, 40, 90, 'エピック', 16, '#b85a3a'),
    fishDef('火山ナマズ', 385, 4.5, 50, 110, 'レジェンダリー', 13, '#7d4a3a', 'long'),
    fishDef('火山錦鯉', 2475, 0.3, 55, 100, 'シークレット', 16, '#e0503c'),
  ],
  yuki: [
    fishDef('雪フナ', 100, 22, 15, 32, 'レア', 15, '#cfe4ee'),
    fishDef('氷コイ', 280, 11, 40, 90, 'エピック', 16, '#9fd8f2'),
    fishDef('雪ナマズ', 520, 4.5, 50, 110, 'レジェンダリー', 13, '#7da8c4', 'long'),
    fishDef('雪錦鯉', 3400, 0.3, 55, 100, 'シークレット', 16, '#eef4f8'),
  ],
  sakura: [
    fishDef('桜フナ', 130, 22, 15, 32, 'レア', 15, '#ffb7d5'),
    fishDef('桜コイ', 360, 11, 40, 90, 'エピック', 16, '#ff8fb8'),
    fishDef('桜バス', 680, 4.5, 45, 90, 'レジェンダリー', 15, '#d86a9a'),
    fishDef('桜錦鯉', 4500, 0.3, 55, 100, 'シークレット', 16, '#ffb7d5'),
  ],
  kinoko: [
    fishDef('きのこフナ', 170, 22, 15, 32, 'エピック', 15, '#e8c9a8'),
    fishDef('きのこコイ', 470, 11, 40, 90, 'エピック', 16, '#c95a3a'),
    fishDef('きのこナマズ', 900, 4.5, 50, 110, 'レジェンダリー', 13, '#8a6238', 'long'),
    fishDef('きのこ錦鯉', 6000, 0.3, 55, 100, 'シークレット', 16, '#e8875a'),
  ],
  rai: [
    fishDef('雷フナ', 220, 22, 15, 32, 'エピック', 15, '#ffe95a'),
    fishDef('雷コイ', 620, 11, 40, 90, 'レジェンダリー', 16, '#ffd166'),
    fishDef('雷バス', 1200, 4.5, 45, 90, 'レジェンダリー', 15, '#8a8ad8'),
    fishDef('雷錦鯉', 8000, 0.3, 55, 100, 'シークレット', 16, '#ffe95a'),
  ],
  ryu: [
    fishDef('竜フナ', 290, 22, 15, 32, 'エピック', 15, '#a8ffd8'),
    fishDef('竜コイ', 820, 11, 40, 90, 'レジェンダリー', 16, '#2fbf8f'),
    fishDef('竜ナマズ', 1600, 4.5, 50, 110, 'ミシック', 13, '#1f8a6b', 'long'),
    fishDef('竜錦鯉', 11000, 0.3, 55, 100, 'シークレット', 16, '#2fbf8f'),
  ],
  shonyu: [
    fishDef('地下湖フナ', 340, 22, 15, 34, 'エピック', 15, '#9fd8e8'),
    fishDef('地下湖コイ', 960, 11, 45, 100, 'レジェンダリー', 16, '#63b8c9'),
    fishDef('地下湖ナマズ', 1850, 4.5, 55, 120, 'ミシック', 13, '#2a6b7d', 'long'),
    fishDef('地下湖錦鯉', 12500, 0.3, 55, 105, 'シークレット', 16, '#63e6be'),
  ],
  sakyu: [
    fishDef('オアシスフナ', 380, 22, 15, 34, 'エピック', 15, '#f2d894'),
    fishDef('オアシスコイ', 1080, 11, 45, 100, 'レジェンダリー', 16, '#e8b86b'),
    fishDef('オアシスナマズ', 2100, 4.5, 55, 120, 'ミシック', 13, '#c98a3a', 'long'),
    fishDef('オアシス錦鯉', 14000, 0.3, 55, 105, 'シークレット', 16, '#ffd166'),
  ],
  momiji: [
    fishDef('紅葉フナ', 430, 22, 15, 34, 'エピック', 15, '#f2a65a'),
    fishDef('紅葉コイ', 1220, 11, 45, 105, 'レジェンダリー', 16, '#e0703a'),
    fishDef('紅葉ナマズ', 2350, 4.5, 55, 125, 'ミシック', 13, '#b83a2f', 'long'),
    fishDef('紅葉錦鯉', 15500, 0.3, 55, 110, 'シークレット', 16, '#ff8a5a'),
  ],
  kyokko: [
    fishDef('氷河フナ', 480, 22, 15, 34, 'エピック', 15, '#cfefff'),
    fishDef('氷河コイ', 1360, 11, 45, 105, 'レジェンダリー', 16, '#63e6be'),
    fishDef('氷河ナマズ', 2600, 4.5, 55, 125, 'ミシック', 13, '#2a8a7d', 'long'),
    fishDef('氷河錦鯉', 17500, 0.3, 55, 110, 'シークレット', 16, '#8affd8'),
  ],
  iseki: [
    fishDef('遺跡フナ', 530, 22, 15, 34, 'エピック', 15, '#d8cfa8'),
    fishDef('遺跡コイ', 1500, 11, 45, 110, 'レジェンダリー', 16, '#b8a86b'),
    fishDef('遺跡ナマズ', 2900, 4.5, 55, 130, 'ミシック', 13, '#8a7a4a', 'long'),
    fishDef('遺跡錦鯉', 19500, 0.3, 55, 115, 'シークレット', 16, '#ffd166'),
  ],
  tenku: [
    fishDef('雲フナ', 590, 22, 15, 34, 'エピック', 15, '#ffffff'),
    fishDef('雲コイ', 1670, 11, 45, 110, 'レジェンダリー', 16, '#a8d8f2'),
    fishDef('雲ナマズ', 3200, 4.5, 55, 130, 'ミシック', 13, '#55a8d8', 'long'),
    fishDef('雲錦鯉', 22000, 0.3, 55, 115, 'シークレット', 16, '#ffd6e8'),
  ],
};
const DEFAULT_POND_FISH = [
  fishDef('ため池フナ', 16, 24, 10, 25, 'コモン', 15, '#a89a6b'),
  fishDef('ため池コイ', 38, 16, 25, 60, 'アンコモン', 16, '#8a7a5a'),
  fishDef('ため池バス', 82, 6, 25, 55, 'レア', 15, '#4a7a4a'),
  fishDef('ため池錦鯉', 440, 0.5, 40, 80, 'ミシック', 16, '#f28c5a'),
];
const BUILTIN_ISLAND_IDS = new Set(BUILTIN_ISLANDS.map((i) => i.id));
// 組み込み16島＋管理者追加10島まで（旧: 組み込み10＋追加10）
const MAX_ISLANDS = 26;
const MAX_FISH_PER_ISLAND = 40;
// ルミ版の魚価格（基本価格・整数ルミ）と品揃え。売却額は makeFish の
// ルミ式（サイズ係数0.85〜1.15×変異の緩和係数）で決まる。
// 期待値（Luck0・変異込み・厳密計算は lumiFishPriceEV）:
// 海 約3.8ルミ/匹、ため池 約4.5ルミ/匹。コモン2、アンコモン3、
// レア6〜8、エピック9〜12、レジェンダリー24、ミシック32〜40、
// シークレット90（変異なし・中サイズで約90ルミ）。
// 時給目安: 40〜50匹/時で序盤 約150〜225ルミ/時（デイリー100ルミより
// 稼げるが、新世界経済を一夜で壊さない範囲）。
const LUMI_FISH_VALUES = {
  '長靴': 2, 'コハダ': 2, 'イワシ': 2, 'アジ': 2, 'サバ': 3, 'サンマ': 3,
  'イカ': 3, 'カニ': 3, 'フグ': 6, 'スズキ': 7, 'タイ': 7, 'ヒラメ': 8,
  'タコ': 10, 'ブリ': 12, 'マグロ': 24, '金の魚': 40, '伝説のクマ魚': 90,
  'フナ': 2, 'コイ': 3, 'ナマズ': 6, 'ブラックバス': 7, 'ライギョ': 9,
  '錦鯉': 32,
};
const LUMI_ROD_IDS = ['wood', 'bamboo', 'carbon', 'yunagi', 'sky', 'coral'];
const LUMI_BAIT_IDS = ['worm', 'shrimp', 'ami', 'squid', 'coralshrimp'];
if (LUMI_MODE) {
  const home = BUILTIN_ISLANDS.find((i) => i.id === 'home');
  home.desc = '新世界の釣り場。海とため池で釣ってルミを稼ごう';
  home.shop = { rods: LUMI_ROD_IDS.slice(), baits: LUMI_BAIT_IDS.slice(), boats: [] };
  for (const f of home.fish) {
    if (LUMI_FISH_VALUES[f.name] !== undefined) f.value = LUMI_FISH_VALUES[f.name];
  }
  for (const f of (POND_FISH_BY_ISLAND.home || [])) {
    if (LUMI_FISH_VALUES[f.name] !== undefined) f.value = LUMI_FISH_VALUES[f.name];
  }
}

// 管理者が追加した定義（Tursoから読み込む。未設定環境ではメモリのみ）
let customIslands = []; // 島定義（fish込み）
let customFish = {}; // islandId -> [魚定義]（既存島への追加分）
let ISLANDS = [];
let worldVersion = 1;
const DOCK_LOCAL = { x: 40.5 * LAYOUT_K, z: 4.5 * LAYOUT_K }; // 船に乗れる場所（桟橋東端）
const BOAT_LOCAL = { x: 40.5 * LAYOUT_K, z: -7.5 * LAYOUT_K }; // 船を出す位置（桟橋北の海上。船着き場から同乗できる距離）
const DISEMBARK_LOCAL = { x: 40.5 * LAYOUT_K, z: 7.5 * LAYOUT_K }; // 到着時に降りる場所
// 水中の隠しエリア。島一覧（ISLANDS）には入れず、図鑑・コンパス・管理画面・
// 告知には出さない。海の渦（WHIRLPOOL）に船で近づいて潜った人だけが入れる。
// 座標は通常の島から遠く離れた南の海底（歩行範囲だけを共有する）。
const DEEP_ISLAND = {
  id: '__deep', name: '？？？', icon: '🫧', ox: 0, oz: 2400, requiredLevel: 1,
  merchant: '', merchantColor: '#2a6b9a', merchantHat: '#ffffff', desc: '',
  shop: { rods: [], baits: [], boats: [] },
  theme: {
    sand: '#c9bd96', grass: '#1f6b7d', path: '#b8ac84', pierWood: '#4a5a6b', pierDark: '#33424f',
    leaves: ['#2fbf8f', '#ff8fa3', '#3a9ad8'], leafEmissive: '#0a3a4a',
    lamp: '#9fe8ff', stallRoofs: ['#2a6b9a', '#2a6b9a'], stallLabels: ['', ''],
    flowers: ['#ff8fa3', '#9fe8ff', '#ffffff', '#b197fc'], rock: '#4a5a6b', glow: true,
  },
  fish: [], pondFish: [],
};
const WHIRLPOOL = { x: -825, z: -962.5, r: 4.5 }; // 潜れる渦（遠い海域の隅。目印はほぼなし）
// 深海エリア（公開）。沖の深海の渦からだけ船で潜れる。隠しの水中エリアとは別物で、
// コンパス・図鑑・ヘルプに出してよい。海底の足場から周りの深海へ投げて釣る。
const ABYSS_VORTEX = { x: 425, z: 475, r: 6 }; // 深海の渦（南東の沖）
// 深海の期待値（Luck0・二重変異込み）は約481コイン/匹で、雪原島（約438）と
// 桜島（約561）の間。必要レベルも雪原島と同じLv15にし、島の進行を
// 飛ばさない「寄り道」程度の稼ぎに抑えている（旧: Lv10・約838で
// 火山〜きのこ島を飛ばしていた）。高レアの価格を圧縮してLuckでの
// 伸びも抑えた（氷の竿Luck140で約721、桜島の約770未満）。
const ABYSS_FISH = [
  fishDef('深海アンコウ', 170, 30, 30, 70, 'コモン', 14, '#4a5a7d', 'angler'),
  fishDef('デメニギス', 230, 22, 10, 20, 'アンコモン', 6, '#7dc9a8', 'fish'),
  fishDef('リュウグウノツカイ', 390, 11, 200, 400, 'レア', 10, '#c9d6e8', 'long'),
  fishDef('深海クラゲ', 570, 6, 30, 80, 'エピック', 8, '#b197fc', 'round'),
  fishDef('ダイオウイカ', 1100, 2.5, 300, 600, 'レジェンダリー', 12, '#e05a7d', 'squid'),
  fishDef('深海クマ魚', 10000, 0.08, 50, 50, 'シークレット', 20, '#3a9ad8', 'bear'),
];
const ABYSS_ISLAND = {
  id: '__abyss', name: '深海', icon: '🌊', ox: 550, oz: 2400, requiredLevel: 15,
  merchant: '', merchantColor: '#2a6b9a', merchantHat: '#ffffff',
  desc: '沖の深海の渦からだけ潜れる深海。発光する魚たちが棲む（Lv15〜）',
  shop: { rods: [], baits: [], boats: [] },
  theme: {
    sand: '#8a94a8', grass: '#1c3a5e', path: '#6b7d94', pierWood: '#4a5a6b', pierDark: '#33424f',
    leaves: ['#2fbf8f', '#ff8fa3', '#3a9ad8'], leafEmissive: '#0a3a4a',
    lamp: '#9fe8ff', stallRoofs: ['#2a6b9a', '#2a6b9a'], stallLabels: ['', ''],
    flowers: ['#ff8fa3', '#9fe8ff', '#ffffff', '#b197fc'], rock: '#33424f', glow: true,
  },
  fish: ABYSS_FISH, pondFish: [],
};
const ABYSS_SPAWN = { x: 550, z: 2410 };
// 深海の足場（歩ける台）。この外側は深海の水面で、投げると深海魚が釣れる
const ABYSS_PLATFORM = { minX: 534, maxX: 566, minZ: 2394, maxZ: 2418 };
const inAbyssZone = (x, z) => x >= ABYSS_ISLAND.ox - 34 && x <= ABYSS_ISLAND.ox + 34
  && z >= ABYSS_ISLAND.oz - 24 && z <= ABYSS_ISLAND.oz + 24;
const DEEP_ALTAR = { x: 0, z: 2400 }; // エンチャントできる祭壇
const DEEP_SPAWN = { x: 0, z: 2410 };
const islandById = (id) => {
  // ルミ版では水中（隠し）・深海エリア自体が存在しない
  if (LUMI_MODE && (id === DEEP_ISLAND.id || id === ABYSS_ISLAND.id)) return null;
  return id === DEEP_ISLAND.id
    ? DEEP_ISLAND
    : id === ABYSS_ISLAND.id
      ? ABYSS_ISLAND
      : ISLANDS.find((i) => i.id === id) || null;
};
const inDeepZone = (x, z) => x >= DEEP_ISLAND.ox - 34 && x <= DEEP_ISLAND.ox + 34
  && z >= DEEP_ISLAND.oz - 24 && z <= DEEP_ISLAND.oz + 24;
const dockPoint = (isl) => ({ x: isl.ox + DOCK_LOCAL.x, z: isl.oz + DOCK_LOCAL.z });
const boatPoint = (isl) => ({ x: isl.ox + BOAT_LOCAL.x, z: isl.oz + BOAT_LOCAL.z });
const disembarkPoint = (isl) => ({ x: isl.ox + DISEMBARK_LOCAL.x, z: isl.oz + DISEMBARK_LOCAL.z });
const PLAZA_POINT_LOCAL = { x: 0, z: 36 * LAYOUT_K }; // 「広場に戻る」の着地点（中央の平地）
const MERCHANT_LOCAL = { x: -33 * LAYOUT_K, z: 63 * LAYOUT_K }; // 商人の立ち位置（ルミ版は(-11,21)）
const plazaPoint = (isl) => ({ x: isl.ox + PLAZA_POINT_LOCAL.x, z: isl.oz + PLAZA_POINT_LOCAL.z });
// ポータル: よりみち島広場の東側と、各ポータル島の同じ場所にある。
// 解放済みのポータル島へ移動でき、帰りもポータルで戻れる。
const PORTAL_LOCAL = { x: 48 * LAYOUT_K, z: 42 * LAYOUT_K };
const PORTAL_ARRIVAL_LOCAL = { x: 39.6 * LAYOUT_K, z: 42 * LAYOUT_K };
const PORTAL_USE_DIST = 4.5;
const portalPoint = (isl) => ({ x: isl.ox + PORTAL_LOCAL.x, z: isl.oz + PORTAL_LOCAL.z });
const portalArrivalPoint = (isl) => ({ x: isl.ox + PORTAL_ARRIVAL_LOCAL.x, z: isl.oz + PORTAL_ARRIVAL_LOCAL.z });
const isPortalIsland = (isl) => !!(isl && isl.portal);
const hasPortal = (isl) => !LUMI_MODE && !!isl && (isl.id === 'home' || !!isl.portal);
// 地形（丘・ため池）の範囲: x±90 / z15..126（2026-12-18に島を約3倍へ拡大。
// 旧 x±30 / z5..42 のローカル配置を3倍にスケールしたもの。建物・木・商人
// などのオブジェクト自体の大きさは変えず、配置だけを広げている）。
// 中央の平地（|x|<=58.5, z<=76.5。商人・屋台・既存の配置）は平らで、
// 外側に丘とため池がある。全島が同じローカル配置の平行移動（追加島も同じ地形）。
const ISLAND_SCALE = LUMI_MODE ? 1 : 3; // 旧ローカル配置→新配置の倍率（保存位置移行にも使う。ルミ版は旧配置の大きさ）
const CENTER_SPREAD = 2.5; // 島中心の展開倍率（旧中心座標→新中心座標）
const WORLD_VER = LUMI_MODE ? 3 : 2; // 保存位置・カスタム島定義の配置バージョン（1=島拡大前、2=拡大後、3=ルミ版の島縮小後）
const PLAZA_LOCAL = {
  minX: -90 * LAYOUT_K, maxX: 90 * LAYOUT_K,
  minZ: 15 * LAYOUT_K, maxZ: 126 * LAYOUT_K,
};
// 歩行可能範囲（矩形の和集合）: 各島の桟橋 + 島全体。柵は無く、地形の外側の
// 砂地の縁（土台 x±100.5 / z10.5..136.5 の少し内側）まで歩けるので、海岸の
// どこからでも上陸して島を一周できる。地形の縁から砂地へは崖スカートの
// 急斜面で、滑り降りはできるが登れない場所もある（海岸沿いに回れば入れる）。
const WALK_LOCAL = {
  minX: -99 * LAYOUT_K, maxX: 99 * LAYOUT_K,
  minZ: 11.4 * LAYOUT_K, maxZ: 135.6 * LAYOUT_K,
};
const POND_LOCAL = {
  x: -57 * LAYOUT_K, z: 99 * LAYOUT_K, rx: 22.5 * LAYOUT_K, rz: 15 * LAYOUT_K,
}; // ため池（島の南西。ルミ版は中心(-19,33)・半径(7.5,5)）
const POND_WATER_Y = 1.16; // 池の水面の高さ（クライアントと同一）
const MAX_SLOPE = 0.5; // これより急な斜面は登れない
let WALK_RECTS = [];
// 地形の高さ（GROUND_Y=1.09 からのオフセット。クライアントと同一ロジック）。
// 丘はガウス型の盛り上がり、ため池は窪み＋土手。平地コアでは0。
// 地形（PLAZA_LOCAL）の外側は、見た目の崖スカート（地形の縁から外へ4.6で
// 海面下 y=-2.8 まで落ちる斜面）に沿って高さを落とし、砂地の上面
// （y約1.03）より下にはならない。急な崖は登れないが滑り降りられる。
// ---- 島ごとの地形フィーチャー（崖・丘・クレーター等） ----
// サーバー・クライアント・管理画面で同一定義。座標は島ローカル（拡大後）。
// [種別, x, z, 高さ, rx, rz]。mesa=崖のある台地（西側に登れる斜面付き）、
// hill/ridge=なだらかな丘・尾根、crater=窪地＋縁、dip=浅い窪地。
// 商人・ポータル・ため池・NPC・主要動線の上には置かない。
const ISLAND_TERRAIN_FEATURES = {
  home: [['hill', -68, 38, 3.5, 20, 16], ['mesa', 74, 78, 3.5, 20, 18], ['ridge', 15, 116, 3, 34, 12], ['hill', 72, 30, 3, 16, 12], ['dip', -2, 92, -1.2, 18, 12], ['hill', 2, 88, 1.8, 20, 12]],
  yunagi: [['mesa', -74, 52, 4.5, 18, 24], ['ridge', 12, 116, 3.2, 34, 12], ['hill', 72, 30, 3, 16, 12], ['mesa', 70, 104, 3.5, 22, 16], ['dip', 8, 90, -1, 20, 12]],
  hoshikuzu: [['crater', 68, 82, 3.2, 24, 20], ['crater', -70, 36, 2.6, 18, 14], ['hill', 10, 118, 3, 30, 12], ['dip', 70, 30, -1.5, 16, 12], ['hill', -4, 88, 1.6, 20, 12]],
  sango: [['ridge', 76, 72, 3.5, 14, 30], ['hill', -70, 38, 3, 18, 14], ['dip', 20, 112, -1.3, 26, 12], ['hill', 64, 112, 3, 18, 12], ['hill', 6, 92, 1.7, 20, 12]],
  kazan: [['mesa', 68, 96, 5, 24, 20], ['ridge', -80, 58, 5, 12, 26], ['hill', 72, 30, 4, 16, 12], ['crater', 8, 116, 3, 24, 12], ['ridge', 0, 90, 2, 24, 10]],
  yuki: [['mesa', 72, 84, 4, 22, 20], ['hill', -70, 38, 4.5, 20, 16], ['ridge', 12, 118, 3.5, 34, 12], ['hill', 72, 30, 3, 16, 12], ['dip', 4, 90, -1.1, 20, 12]],
  sakura: [['ridge', 74, 76, 4, 16, 34], ['hill', -70, 38, 3.2, 18, 14], ['hill', 18, 114, 3, 28, 12], ['dip', 70, 30, -1.2, 16, 12], ['hill', 0, 90, 1.8, 20, 12]],
  kinoko: [['dip', 68, 84, -1.8, 24, 18], ['hill', -70, 38, 3.5, 18, 14], ['mesa', 24, 116, 3, 26, 12], ['hill', 72, 30, 3, 16, 12], ['hill', 2, 88, 1.6, 20, 12]],
  rai: [['mesa', 72, 82, 5.5, 20, 22], ['ridge', -80, 56, 6, 12, 28], ['hill', 12, 116, 3.5, 32, 12], ['hill', -70, 34, 3.5, 16, 12], ['ridge', 4, 90, 2.2, 24, 10]],
  ryu: [['ridge', 10, 118, 5, 40, 10], ['mesa', 72, 84, 4.5, 22, 18], ['hill', -70, 38, 3.5, 18, 14], ['ridge', 74, 34, 4, 14, 16], ['hill', -2, 88, 1.8, 20, 12]],
  shonyu: [['mesa', 70, 88, 4.5, 24, 20], ['ridge', -80, 54, 5, 12, 26], ['hill', 12, 116, 3, 30, 12], ['dip', 70, 30, -1.4, 16, 12], ['dip', 6, 90, -1.2, 20, 12]],
  sakyu: [['ridge', 14, 116, 4, 38, 12], ['ridge', -78, 52, 3.5, 14, 30], ['hill', 74, 70, 3, 18, 16], ['mesa', 68, 104, 3, 22, 16], ['hill', 0, 92, 1.7, 20, 12]],
  momiji: [['dip', 68, 84, -2, 22, 20], ['ridge', 16, 118, 4.5, 34, 12], ['hill', -70, 38, 3.5, 18, 14], ['ridge', 74, 34, 3.5, 14, 16], ['hill', 4, 88, 1.8, 20, 12]],
  kyokko: [['mesa', 72, 86, 4.5, 22, 20], ['hill', -70, 38, 4, 18, 14], ['ridge', 12, 118, 3.5, 32, 12], ['dip', 70, 30, -1.3, 16, 12], ['hill', -2, 90, 1.7, 20, 12]],
  iseki: [['mesa', 68, 98, 3.5, 24, 18], ['ridge', -78, 54, 3.5, 12, 28], ['hill', 72, 32, 3, 16, 12], ['hill', 14, 116, 3, 30, 12], ['ridge', 2, 90, 1.9, 24, 10]],
  tenku: [['mesa', 72, 86, 4.5, 22, 20], ['hill', -70, 38, 4, 20, 16], ['ridge', 14, 118, 3.5, 34, 12], ['hill', 72, 30, 3, 16, 12], ['hill', 4, 90, 1.8, 20, 12]],
};
// テラス化: なだらかな高さを「平らな段＋急な段差」へ量子化する。
// Fisch風の段々畑状の地形（平らな段と垂直に近い岩壁）の文法。
function terraceStep(h, step) {
  if (h <= 0) return h;
  const n = Math.floor(h / step);
  const f = h / step - n;
  const t = Math.max(0, Math.min(1, (f - 0.62) / 0.38));
  return (n + t * t * (3 - 2 * t)) * step;
}
function islandFeatureHeight(islandId, lx, lz) {
  const list = ISLAND_TERRAIN_FEATURES[islandId];
  if (!list) return 0;
  // ため池の上では効かせない（池底・水面を壊さない）
  const pe = ((lx - POND_LOCAL.x) / POND_LOCAL.rx) ** 2
    + ((lz - POND_LOCAL.z) / POND_LOCAL.rz) ** 2;
  if (pe < 1.7) return 0;
  const pondMaskT = Math.max(0, Math.min(1, (pe - 1.7) / 1.1));
  const pondMask = pondMaskT * pondMaskT * (3 - 2 * pondMaskT);
  let h = 0;
  for (const [type, fxRaw, fzRaw, fhRaw, rxRaw, rzRaw] of list) {
    // 表自体は3倍配置の原文のまま。ルミ版は配置だけ1/3に縮め高さは不変
    const fx = fxRaw * LAYOUT_K, fz = fzRaw * LAYOUT_K;
    const rx = rxRaw * LAYOUT_K, rz = rzRaw * LAYOUT_K;
    const fh = fhRaw > 0 ? fhRaw * 1.4 : fhRaw * 1.2; // 高低差を大きく
    const e = Math.sqrt(((lx - fx) / rx) ** 2 + ((lz - fz) / rz) ** 2);
    if (type === 'mesa') {
      // 台地: 内側は平らな段、縁は垂直に近い岩壁。西側だけ坂道で登れる
      // （西向きの面ほど縁の遷移を広げて緩やかな坂にする）
      const west = e > 0.01 ? Math.max(0, -((lx - fx) / rx) / e) : 0;
      const edgeW = 0.16 + 0.95 * west * west;
      if (e < 1) {
        const t = Math.max(0, Math.min(1, (1 - e) / edgeW));
        h += fh * (t * t * (3 - 2 * t));
      }
      const gx = (lx - (fx - rx * 1.05)) / (rx * 0.9);
      const gz = (lz - fz) / (rz * 0.8);
      h += fh * 0.22 * Math.exp(-(gx * gx + gz * gz));
    } else if (type === 'crater') {
      h += terraceStep(fh * Math.exp(-(((e - 0.82) / 0.2) ** 2)), 1.1);
      h -= fh * 0.55 * Math.exp(-((e / 0.55) ** 2));
    } else if (type === 'dip') {
      h += fh * Math.exp(-(e * e));
    } else { // hill / ridge は段々のテラスにする
      h += terraceStep(fh * Math.exp(-(e * e * 1.12)), 1.1);
    }
  }
  return h * pondMask;
}
function terrainHeightLocal(lx, lz, islandId) {
  const rawLx = lx, rawLz = lz;
  // 島拡大（3倍）に合わせ、旧地形の形を3倍に引き伸ばして評価する。
  // 高さ自体は変えないので、丘・岩山はなだらかになり登れない壁にはならない。
  lx /= ISLAND_SCALE;
  lz /= ISLAND_SCALE;
  if (lz < 5) return 0; // 桟橋と北側の砂地は平ら（旧PLAZA_LOCAL.minZ）
  const cx = Math.max(-30, Math.min(30, lx));
  const cz = Math.max(5, Math.min(42, lz));
  const outside = Math.max(Math.abs(lx - cx), Math.abs(lz - cz));
  if (outside > 0) {
    const edgeH = terrainHeightLocal(cx * ISLAND_SCALE, cz * ISLAND_SCALE, islandId);
    const t = Math.min(1, outside / 4.6);
    const s = t * t * (3 - 2 * t);
    const skirtY = (1.09 + edgeH) + (-2.8 - (1.09 + edgeH)) * s;
    return Math.max(-0.06, skirtY - 1.09);
  }
  const bumps = [
    [24, 29, 5.0, 11], [-25, 13, 3.0, 9], [25, 13, 2.7, 9],
    [0, 41, 3.6, 14], [14, 37, 3.2, 10], [-28, 41, 8.0, 5], // 最後は急な岩山
  ];
  let h = 0;
  for (const [bx, bz, bh, r] of bumps) {
    const d2 = (lx - bx) ** 2 + (lz - bz) ** 2;
    h += bh * Math.exp(-d2 / (r * r));
  }
  // 平地コアの外へ出るほど丘が効く（商人・屋台まわりは平ら）
  const dxo = Math.max(0, Math.abs(lx) - 19.5);
  const dzo = Math.max(0, lz - 25.5);
  const dout = Math.hypot(dxo, dzo);
  const t = Math.min(1, dout / 6);
  h *= t * t * (3 - 2 * t);
  h = terraceStep(h * 1.25, 1.15); // 旧丘も段々のテラス＋高低差増し
  // 桟橋との境目（z=5）で段差にならないよう北側はなだらかに落とす
  const tz = Math.max(0, Math.min(1, (lz - 4) / 5));
  h *= tz * tz * (3 - 2 * tz);
  // ため池の窪みと土手（旧ため池中心 -19,33 / 半径 7.5,5）
  const e = ((lx + 19) / 7.5) ** 2 + ((lz - 33) / 5) ** 2;
  {
    const k = Math.max(0, Math.min(1, (2.6 - e) / 2.0));
    const ks = k * k * (3 - 2 * k);
    h = h * (1 - ks) + (-0.45) * ks;
    h += 0.3 * Math.exp(-((Math.sqrt(e) - 1.3) ** 2) / 0.3); // 土手
  }
  return h + islandFeatureHeight(islandId, rawLx, rawLz);
}
// 深海・水中ゾーンは島拡大の対象外（内部レイアウト不変）なので、
// 地形は旧スケールのまま評価する（見た目の床メッシュと一致させる）
function terrainHeightForIsland(isl, lx, lz) {
  return (isl.id === DEEP_ISLAND.id || isl.id === ABYSS_ISLAND.id)
    ? terrainHeightLocal(lx * ISLAND_SCALE, lz * ISLAND_SCALE)
    : terrainHeightLocal(lx, lz, isl.id);
}
function terrainHeightAt(x, z) {
  const hit = islandAt(x, z);
  if (!hit) return 0;
  return terrainHeightForIsland(hit.island, x - hit.island.ox, z - hit.island.oz);
}
// ため池の中か（歩行不可の水面）。島判定は歩行範囲内のみ
function pondEllipse(x, z) {
  for (const isl of ISLANDS) {
    const e = ((x - isl.ox - POND_LOCAL.x) / POND_LOCAL.rx) ** 2
      + ((z - isl.oz - POND_LOCAL.z) / POND_LOCAL.rz) ** 2;
    if (e <= 1) return { island: isl, e };
  }
  return null;
}
function inPond(x, z) {
  const p = pondEllipse(x, z);
  return !!p && p.e < 0.82; // 岸ぎりぎりまでは歩ける
}
// 障害物（円形コリジョン。クライアントのOBSTACLES_LOCALと同一）:
// 木・ベンチ・樽・木箱・ランタン・屋台・岩・看板の柱など。
// 全島が同じローカル配置なので、リアルタイム追加島にも同じ判定が効く。
// 島ごとの大きな装飾プロップ。[種別, x, z, 当たり判定半径, 高さ]
// サーバーは当たり判定、クライアントは描画に同じ定義を使う。
const ISLAND_FEATURE_PROPS = {
  home: [['boulder', -68, 38, 1.6, 2.2], ['pillar', 74, 70, 0.7, 4.5], ['pillar', 74, 86, 0.7, 4.5], ['arch', 15, 116, 0, 5], ['boulder', 60, 104, 1.3, 1.8], ['boulder', -84, 62, 1.2, 1.6]],
  yunagi: [['spire', -74, 40, 1.4, 7], ['spire', -74, 64, 1.2, 5.5], ['boulder', 70, 96, 1.5, 2], ['pillar', 58, 112, 0.6, 3.6], ['boulder', 84, 30, 1.1, 1.5]],
  hoshikuzu: [['crystal', 68, 82, 0.9, 5], ['crystal', 52, 70, 0.7, 3.4], ['crystal', 84, 94, 0.7, 3.8], ['crystal', -70, 36, 0.8, 4], ['boulder', 10, 118, 1.4, 1.8]],
  sango: [['arch', 76, 60, 0, 6], ['arch', 76, 86, 0, 5], ['boulder', -70, 38, 1.4, 1.9], ['spire', 64, 112, 1.1, 4.2], ['boulder', 20, 124, 1.2, 1.5]],
  kazan: [['spire', 52, 84, 1.5, 8], ['spire', 84, 108, 1.3, 6.5], ['spire', -80, 46, 1.2, 6], ['spire', -80, 70, 1.1, 5], ['boulder', 8, 116, 1.5, 2]],
  yuki: [['spire', 72, 72, 1.3, 6.5], ['spire', 84, 96, 1.2, 5.5], ['dome', -70, 38, 2.2, 3], ['crystal', 56, 96, 0.7, 3.6], ['boulder', 12, 118, 1.4, 1.8]],
  sakura: [['pillar', 74, 58, 0.6, 4], ['pillar', 74, 94, 0.6, 4], ['boulder', -70, 38, 1.4, 1.9], ['boulder', 18, 114, 1.3, 1.7], ['pillar', 58, 76, 0.55, 3.4]],
  kinoko: [['mushroom', 68, 84, 1.2, 6], ['mushroom', 54, 72, 0.9, 4.2], ['mushroom', 82, 96, 0.9, 4.6], ['mushroom', -70, 38, 1, 5], ['boulder', 24, 116, 1.4, 1.8]],
  rai: [['spire', 72, 70, 1.4, 9], ['spire', 84, 94, 1.2, 7], ['spire', -80, 44, 1.2, 7], ['spire', -80, 68, 1.1, 6], ['pillar', 12, 116, 0.6, 5]],
  ryu: [['spire', -18, 118, 1.2, 5.5], ['spire', 2, 118, 1.3, 7], ['spire', 22, 118, 1.2, 6], ['spire', 40, 118, 1.1, 5], ['boulder', 72, 74, 1.6, 2.2], ['spire', 74, 34, 1.1, 5.5]],
  shonyu: [['spire', 52, 76, 1.4, 7.5], ['spire', 86, 100, 1.3, 6.5], ['arch', 70, 70, 0, 6], ['spire', -80, 54, 1.2, 6], ['crystal', 12, 116, 0.8, 3.8]],
  sakyu: [['boulder', -78, 40, 1.5, 2], ['boulder', -78, 66, 1.3, 1.8], ['pillar', 54, 112, 0.7, 4.4], ['pillar', 82, 112, 0.7, 4.4], ['boulder', 14, 124, 1.3, 1.6]],
  momiji: [['arch', 68, 72, 0, 5.5], ['boulder', 52, 96, 1.5, 2], ['boulder', 84, 84, 1.3, 1.8], ['pillar', 16, 118, 0.6, 4], ['boulder', -70, 38, 1.4, 1.9]],
  kyokko: [['crystal', 72, 74, 0.9, 6], ['crystal', 84, 98, 0.8, 5], ['crystal', 56, 98, 0.7, 4], ['spire', -70, 38, 1.2, 5.5], ['boulder', 12, 118, 1.4, 1.8]],
  iseki: [['column', 52, 90, 0.8, 6], ['column', 84, 106, 0.8, 5], ['column', -78, 42, 0.8, 5.5], ['column', -78, 66, 0.8, 4], ['boulder', 14, 116, 1.5, 2]],
  tenku: [['waterfall', 50, 86, 0, 9], ['spire', 84, 74, 1.2, 6], ['dome', -70, 38, 2.4, 3.2], ['crystal', 60, 104, 0.7, 3.8], ['boulder', 14, 118, 1.4, 1.8]],
};
// ---- 村の配置（建物・はしご・小物・岩ブロック） ----
// Fisch風の「段の上に建物が並ぶ村」の密度感を作る共有定義。
// サーバーは当たり判定、クライアントは描画に同じ定義を使う。
// 島ごとに壁・屋根・樹木の様式を変える。カスタム島には置かない。
const ISLAND_VILLAGE_STYLE = {
  home: { wall: 0xf3e3c2, roof: 0xb3543f, trim: 0x77522f, tree: 'round', lamp: 0xffd9a0 },
  yunagi: { wall: 0xf7e8d0, roof: 0xc97a52, trim: 0x8a5a3a, tree: 'round', lamp: 0xffc98a },
  hoshikuzu: { wall: 0xd8d4f0, roof: 0x5a4a9a, trim: 0x3a3266, tree: 'pine', lamp: 0x9fe8ff },
  sango: { wall: 0xfff3e0, roof: 0x2a9a8a, trim: 0x8a6238, tree: 'palm', lamp: 0xffe9a8 },
  kazan: { wall: 0x5a463c, roof: 0x2e2422, trim: 0x1e1614, tree: 'dead', lamp: 0xff8a3c },
  yuki: { wall: 0xeef4f8, roof: 0x5a8ab8, trim: 0x5a6874, tree: 'pine', lamp: 0xffd9a0 },
  sakura: { wall: 0xfff0f4, roof: 0xb03a5a, trim: 0x7d5a3d, tree: 'sakura', lamp: 0xffd9e8 },
  kinoko: { wall: 0xf2e3c2, roof: 0xc95a3a, trim: 0x8a6238, tree: 'mushroom', lamp: 0xd8ffb0 },
  rai: { wall: 0x454e63, roof: 0x242c3c, trim: 0xb87333, tree: 'pine', lamp: 0xffe95a },
  ryu: { wall: 0xe8f0e4, roof: 0x2f7d5a, trim: 0x8a4a3a, tree: 'round', lamp: 0xffd166 },
  shonyu: { wall: 0xc8d4dc, roof: 0x4a5a6b, trim: 0x33424f, tree: 'pine', lamp: 0x9fe8ff },
  sakyu: { wall: 0xf0dcb0, roof: 0xc9a86b, trim: 0x9a7a4a, tree: 'palm', lamp: 0xffd9a0 },
  momiji: { wall: 0xf7e8d8, roof: 0xb03a2e, trim: 0x5e4632, tree: 'maple', lamp: 0xffc98a },
  kyokko: { wall: 0xe8f4fc, roof: 0x3a6b8a, trim: 0x2a4a5e, tree: 'pine', lamp: 0xa8ffe0 },
  iseki: { wall: 0xd8c8a8, roof: 0x9a8a6a, trim: 0x7a6a4e, tree: 'round', lamp: 0xffd166 },
  tenku: { wall: 0xffffff, roof: 0x8ab8d8, trim: 0xc9a86b, tree: 'pine', lamp: 0xfff3b0 },
};
const villageLayoutCache = {};
function villageHash01(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}
// 建物一覧（島ローカル）。商人の店は商人の真後ろ、倉庫は東の屋台の後ろ。
// [種別, x, z, 幅, 奥行, 高さ, 向き]。店と倉庫以外は島ごとに少しずらす。
function islandBuildings(islandId) {
  if (!ISLAND_VILLAGE_STYLE[islandId]) return [];
  const cacheKey = 'b:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  // ルミ版は縮小した島に合わせ商人の店だけの手配置（オブジェクトの大きさは不変・
  // 島ごとのずらしもなし。家・倉庫・物置は置かない）。商人(-11,21)の真後ろが店。
  const tpl = LUMI_MODE ? [
    ['shop', -4, 29, 12, 8.5, 5.4, 0],
  ] : [
    ['shop', -33, 77, 14, 9.5, 5.4, 0],
    ['warehouse', 34, 77, 11.5, 8.5, 4.8, 0],
    ['house', -18, 29, 9.5, 7.5, 4.6, 0.12],
    ['house', -68, 34, 9.5, 7.5, 4.6, 0.35],
    ['house', 70, 29, 9.5, 7.5, 4.6, -0.3],
    ['house', 77, 63, 9, 7.5, 4.4, -0.45],
    ['house', -80, 76, 8.5, 7, 4.2, 0.5],
    ['shed', 16, 112, 8.5, 6.5, 3.9, 0.2],
  ];
  const result = tpl.map(([kind, x, z, w, d, h, ry], i) => {
    const jx = (LUMI_MODE || i < 2) ? 0 : (villageHash01(`${islandId}:bx:${i}`) - 0.5) * 5;
    const jz = (LUMI_MODE || i < 2) ? 0 : (villageHash01(`${islandId}:bz:${i}`) - 0.5) * 5;
    const jr = (LUMI_MODE || i < 2) ? 0 : (villageHash01(`${islandId}:br:${i}`) - 0.5) * 0.35;
    return { kind, x: x + jx, z: z + jz, w, d, h, ry: ry + jr };
  });
  villageLayoutCache[cacheKey] = result;
  return result;
}
// 建物の当たり判定（外周を円で囲む。内側へ入れない）
function buildingObstacleCircles(b) {
  const circles = [];
  const cos = Math.cos(b.ry), sin = Math.sin(b.ry);
  const nx = Math.max(2, Math.round(b.w / 3.6));
  const nz = Math.max(2, Math.round(b.d / 3.6));
  for (let i = 0; i <= nx; i++) {
    for (let j = 0; j <= nz; j++) {
      if (i > 0 && i < nx && j > 0 && j < nz) continue; // 外周のみ
      const lx = -b.w / 2 + (b.w * i) / nx;
      const lz = -b.d / 2 + (b.d * j) / nz;
      circles.push({
        x: b.x + lx * cos - lz * sin,
        z: b.z + lx * sin + lz * cos,
        r: 2.05,
      });
    }
  }
  for (const lx of [-b.w / 4, 0, b.w / 4]) {
    circles.push({
      x: b.x + lx * cos, z: b.z + lx * sin,
      r: Math.min(b.w, b.d) / 2 - 0.6,
    });
  }
  return circles;
}
// はしご（段差の移動手段）。高い地形フィーチャーの崖側の面に2か所。
// 近づいてボタンを押すと反対側の端へ移動する（登る／降りる両方向）。
function islandLadders(islandId) {
  const cacheKey = 'l:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  const buildings = islandBuildings(islandId);
  const options = [];
  for (const [type, fx, fz, fh, rx, rz] of (ISLAND_TERRAIN_FEATURES[islandId] || [])) {
    if (fh <= 0 || type === 'dip') continue;
    // 4つの面を試し、崖らしい高低差があり、動線や建物に被らない面を選ぶ
    for (const [dx, dz, r] of [[1, 0, rx], [-1, 0, rx], [0, 1, rz], [0, -1, rz]]) {
      const bottom = {
        x: (fx + dx * (r + 1.6)) * LAYOUT_K, z: (fz + dz * (r + 1.6)) * LAYOUT_K,
      };
      const top = {
        x: (fx + dx * Math.max(3, r - 3.6)) * LAYOUT_K,
        z: (fz + dz * Math.max(3, r - 3.6)) * LAYOUT_K,
      };
      if (Math.abs(bottom.x) > 94 * LAYOUT_K || bottom.z < 16 * LAYOUT_K
        || bottom.z > 132 * LAYOUT_K) continue;
      if (Math.abs(top.x) > 94 * LAYOUT_K || top.z < 16 * LAYOUT_K
        || top.z > 132 * LAYOUT_K) continue;
      const pe = ((bottom.x - POND_LOCAL.x) / (POND_LOCAL.rx + 4 * LAYOUT_K)) ** 2
        + ((bottom.z - POND_LOCAL.z) / (POND_LOCAL.rz + 4 * LAYOUT_K)) ** 2;
      if (pe < 1) continue;
      if (Math.hypot(bottom.x - MERCHANT_LOCAL.x, bottom.z - MERCHANT_LOCAL.z)
        < 11 * LAYOUT_K) continue; // 商人
      if (Math.hypot(bottom.x - PORTAL_LOCAL.x, bottom.z - PORTAL_LOCAL.z)
        < 10 * LAYOUT_K) continue; // ポータル
      if (buildings.some((b) => Math.hypot(bottom.x - b.x, bottom.z - b.z)
        < Math.max(b.w, b.d) / 2 + 3.5
        || Math.hypot(top.x - b.x, top.z - b.z) < Math.max(b.w, b.d) / 2 + 3.5)) continue;
      const diff = Math.abs(
        terrainHeightLocal(top.x, top.z, islandId)
        - terrainHeightLocal(bottom.x, bottom.z, islandId));
      if (diff > 1.1) options.push({ bottom, top, height: fh * 1.4, diff, fx, fz });
    }
  }
  options.sort((a, b) => b.diff - a.diff);
  const result = [];
  for (const opt of options) {
    if (result.some((r) => r.fx === opt.fx && r.fz === opt.fz)) continue;
    result.push({ bottom: opt.bottom, top: opt.top, height: opt.height });
    if (result.length >= 2) break;
  }
  villageLayoutCache[cacheKey] = result;
  return result;
}
// 小物（ランタン・木箱・樽）の配置。道沿いと建物の脇に置く。
function islandPropSpots(islandId) {
  // ルミ版は必要なものだけ（ランタン・木箱・樽等の装飾小物なし）
  if (LUMI_MODE || !ISLAND_VILLAGE_STYLE[islandId]) return { lanterns: [], crates: [], barrels: [] };
  const cacheKey = 'p:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  const lanternTpl = [
    [-7, 24], [7, 40], [-7, 56], [7, 66], [-20, 48], [-46, 54],
    [14, 54], [34, 48], [-40, 84], [30, 18], [50, 18], [-14, 70],
    [22, 70], [-58, 44], [58, 52], [0, 96],
  ];
  // ルミ版は8個。4番(-20,48)は縮小するとNPCみなと(-6,16)と重なるため
  // 除き、代わりに9番(30,18)を使う（添字は元の表のまま）
  const lanterns = lanternTpl
    .map(([x, z], i) => [
      x * LAYOUT_K + (villageHash01(`${islandId}:lx:${i}`) - 0.5) * 2,
      z * LAYOUT_K + (villageHash01(`${islandId}:lz:${i}`) - 0.5) * 2,
    ])
    .filter((_, i) => !LUMI_MODE || [0, 1, 2, 3, 5, 6, 7, 9].includes(i));
  const crates = [];
  const barrels = [];
  islandBuildings(islandId).forEach((b, i) => {
    const side = i % 2 ? 1 : -1;
    crates.push([b.x + side * (b.w / 2 + 1.6), b.z - b.d / 2 + 1]);
    barrels.push([b.x - side * (b.w / 2 + 1.4), b.z - b.d / 2 + 0.6]);
    if (i < 3) crates.push([b.x + side * (b.w / 2 + 1.6), b.z - b.d / 2 + 2.8]);
  });
  const result = { lanterns, crates, barrels };
  villageLayoutCache[cacheKey] = result;
  return result;
}
// 角ばった大きな岩ブロックの散らし（崖・海岸のシルエット＋島内の岩壁感）。
// 主要動線・建物・ため池・商人・ポータルを避ける決定的配置。
function islandRockSpots(islandId) {
  if (!ISLAND_VILLAGE_STYLE[islandId]) return [];
  const cacheKey = 'r:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  const segDist = (x, z, ax, az, bx, bz) => {
    const dx = bx - ax, dz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
    return Math.hypot(x - (ax + dx * t), z - (az + dz * t));
  };
  const buildings = islandBuildings(islandId);
  const spots = [];
  // ルミ版は6個。境界と除外中心はLAYOUT_K倍、動線距離のしきい値は約半分
  const exclK = LUMI_MODE ? 0.5 : 1;
  const rockGoal = LUMI_MODE ? 6 : 30;
  for (let i = 0; i < (LUMI_MODE ? 2000 : 500) && spots.length < rockGoal; i++) {
    const x = -94 * LAYOUT_K + villageHash01(`${islandId}:rkx:${i}`) * 188 * LAYOUT_K;
    const z = 17 * LAYOUT_K + villageHash01(`${islandId}:rkz:${i}`) * 116 * LAYOUT_K;
    const pe = ((x - POND_LOCAL.x) / (POND_LOCAL.rx + 5)) ** 2
      + ((z - POND_LOCAL.z) / (POND_LOCAL.rz + 5)) ** 2;
    if (pe < 1) continue;
    if (Math.hypot(x - MERCHANT_LOCAL.x, z - MERCHANT_LOCAL.z) < 12 * exclK) continue;
    if (Math.hypot(x - PORTAL_LOCAL.x, z - PORTAL_LOCAL.z) < 10 * exclK) continue;
    if (Math.hypot(x, z - 42 * LAYOUT_K) < 13 * exclK) continue;
    if (segDist(x, z, 40.5 * LAYOUT_K, 12 * LAYOUT_K,
      MERCHANT_LOCAL.x, MERCHANT_LOCAL.z) < 6 * exclK) continue;
    if (segDist(x, z, MERCHANT_LOCAL.x, MERCHANT_LOCAL.z,
      -34 * LAYOUT_K, 88 * LAYOUT_K) < 6 * exclK) continue;
    if (segDist(x, z, MERCHANT_LOCAL.x, MERCHANT_LOCAL.z,
      PORTAL_LOCAL.x, PORTAL_LOCAL.z) < 6 * exclK) continue;
    if (segDist(x, z, 0, 20 * LAYOUT_K, 0, 66 * LAYOUT_K) < 5.5 * exclK) continue;
    if (buildings.some((b) => Math.hypot(x - b.x, z - b.z) < Math.max(b.w, b.d) / 2 + 4.5)) continue;
    if (LUMI_MODE) {
      // 岩は大きさ不変のため、海岸の砂地帯に置くと一周が塞がる。
      // はしご両端・NPC・スポーンにも重ねない
      if (Math.abs(x) > 29 || z > 41.5 || z < 7) continue;
      if (Math.hypot(x - 8, z - 12) < 3 || Math.hypot(x + 6, z - 16) < 3) continue;
      if (Math.hypot(x, z - 8.5) < 3) continue;
      if (islandLadders(islandId).some((lad) => [lad.bottom, lad.top]
        .some((pt) => Math.hypot(x - pt.x, z - pt.z) < 4))) continue;
    }
    if (spots.some(([sx, sz]) => Math.hypot(sx - x, sz - z) < (LUMI_MODE ? 5 : 9))) continue;
    const s = 0.9 + villageHash01(`${islandId}:rks:${i}`) * 1.9;
    spots.push([Math.round(x * 10) / 10, Math.round(z * 10) / 10, Math.round(s * 100) / 100]);
  }
  villageLayoutCache[cacheKey] = spots;
  return spots;
}
// 村まわりの当たり判定（建物・ランタン・木箱・樽・岩ブロック）
function villageObstacleCircles(islandId) {
  const cacheKey = 'o:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  const circles = [];
  for (const b of islandBuildings(islandId)) circles.push(...buildingObstacleCircles(b));
  const props = islandPropSpots(islandId);
  for (const [x, z] of props.lanterns) circles.push({ x, z, r: 0.32 });
  for (const [x, z] of props.crates) circles.push({ x, z, r: 0.72 });
  for (const [x, z] of props.barrels) circles.push({ x, z, r: 0.55 });
  for (const [x, z, s] of islandRockSpots(islandId)) circles.push({ x, z, r: s * 0.82 });
  villageLayoutCache[cacheKey] = circles;
  return circles;
}
// 散らし木の配置（決定的乱数。サーバー・クライアント同一）。
// 主要動線・商人・ポータル・ため池・NPCまわりと急斜面を避ける。
function scatterTreeSpots(islandId) {
  if (!ISLAND_TERRAIN_FEATURES[islandId]) return [];
  const cacheKey = 't:' + islandId;
  if (villageLayoutCache[cacheKey]) return villageLayoutCache[cacheKey];
  let seed = [...islandId].reduce((a, ch) => a * 31 + ch.charCodeAt(0), 11);
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const segDist = (x, z, ax, az, bx, bz) => {
    const dx = bx - ax, dz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
    return Math.hypot(x - (ax + dx * t), z - (az + dz * t));
  };
  // ルミ版は14本。境界と除外中心はLAYOUT_K倍、距離しきい値は約半分
  const exclK = LUMI_MODE ? 0.5 : 1;
  const clear = (x, z) => {
    if (Math.abs(x) > 90 * LAYOUT_K || z < 20 * LAYOUT_K
      || z > 128 * LAYOUT_K) return false;
    const pe = ((x - POND_LOCAL.x) / (POND_LOCAL.rx + 7)) ** 2
      + ((z - POND_LOCAL.z) / (POND_LOCAL.rz + 7)) ** 2;
    if (pe < 1) return false;
    if (Math.hypot(x - MERCHANT_LOCAL.x, z - MERCHANT_LOCAL.z)
      < 13 * exclK) return false; // 商人
    if (Math.hypot(x - PORTAL_LOCAL.x, z - PORTAL_LOCAL.z)
      < 11 * exclK) return false; // ポータル
    if (Math.hypot(x, z - 42 * LAYOUT_K) < 15 * exclK) return false; // NPC・広場
    if (segDist(x, z, 40.5 * LAYOUT_K, 12 * LAYOUT_K,
      MERCHANT_LOCAL.x, MERCHANT_LOCAL.z) < 7 * exclK) return false; // 船着き場→商人
    if (segDist(x, z, MERCHANT_LOCAL.x, MERCHANT_LOCAL.z,
      -34 * LAYOUT_K, 88 * LAYOUT_K) < 7 * exclK) return false; // 商人→ため池
    if (segDist(x, z, MERCHANT_LOCAL.x, MERCHANT_LOCAL.z,
      PORTAL_LOCAL.x, PORTAL_LOCAL.z) < 7 * exclK) return false; // 商人→ポータル
    if (segDist(x, z, 0, 20 * LAYOUT_K, 0, 66 * LAYOUT_K)
      < 6 * exclK) return false; // 中央の道
    if (LUMI_MODE) {
      // NPC(8,12)/(-6,16)とはしご両端に重ねない
      if (Math.hypot(x - 8, z - 12) < 2.5
        || Math.hypot(x + 6, z - 16) < 2.5) return false;
      if (islandLadders(islandId).some((lad) => [lad.bottom, lad.top]
        .some((pt) => Math.hypot(x - pt.x, z - pt.z) < 2.5))) return false;
    }
    return true;
  };
  const spots = [];
  const treeGoal = LUMI_MODE ? 8 : 36;
  for (let i = 0; i < 900 && spots.length < treeGoal; i++) {
    const x = -90 * LAYOUT_K + rnd() * 180 * LAYOUT_K;
    const z = 20 * LAYOUT_K + rnd() * 108 * LAYOUT_K;
    if (!clear(x, z)) continue;
    if (spots.some(([sx, sz]) => Math.hypot(sx - x, sz - z)
      < (LUMI_MODE ? 4.5 : 6.5))) continue;
    if (islandBuildings(islandId).some((b) => Math.hypot(x - b.x, z - b.z) < Math.max(b.w, b.d) / 2 + 4)) continue;
    const e = 1.2;
    const gx = (terrainHeightLocal(x + e, z, islandId)
      - terrainHeightLocal(x - e, z, islandId)) / (2 * e);
    const gz = (terrainHeightLocal(x, z + e, islandId)
      - terrainHeightLocal(x, z - e, islandId)) / (2 * e);
    if (Math.hypot(gx, gz) > 0.5) continue; // 崖面には生やさない
    spots.push([Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
  }
  villageLayoutCache[cacheKey] = spots;
  return spots;
}
const OBSTACLES_LOCAL = [
  { x: -36, z: 13.65, r: 0.35 }, { x: 36, z: 13.65, r: 0.35 }, // 桟橋ランプ
  { x: -22.5, z: 11.7, r: 0.55 }, { x: 20.4, z: 12, r: 0.55 }, { x: 40.5, z: 11.4, r: 0.55 }, // 樽
  { x: -39, z: 25.5, r: 0.6 }, { x: -27, z: 60, r: 0.6 }, { x: 39, z: 57, r: 0.6 },
  { x: 48, z: 24, r: 0.6 }, { x: -48, z: 48, r: 0.6 }, { x: 24, z: 27, r: 0.6 }, // 木
  { x: -15, z: 31.5, r: 1.0 }, { x: 16.5, z: 47.4, r: 1.0 }, { x: -36, z: 39.6, r: 1.0 }, // ベンチ
  { x: -12, z: 19.5, r: 0.85 }, { x: 36, z: 20.4, r: 0.85 }, { x: -43.5, z: 64.5, r: 0.85 }, // 木箱・樽
  { x: -9, z: 24, r: 0.35 }, { x: 9, z: 54, r: 0.35 }, { x: 30, z: 39.6, r: 0.35 }, // ランタン
  { x: -33, z: 66.6, r: 2.3 }, { x: 33, z: 66.6, r: 2.3 }, // 屋台
  { x: 8.4, z: 17.7, r: 0.35 }, // 案内板
  { x: -9.6, z: 18.6, r: 0.25 }, { x: 9.6, z: 18.6, r: 0.25 }, // 島名看板の柱
  { x: -51, z: 63, r: 0.75 }, { x: 51.6, z: 45, r: 0.95 },
  { x: -18, z: 68.4, r: 0.6 }, { x: 46.5, z: 67.5, r: 0.7 }, // 岩
  { x: 44.4, z: 0.6, r: 0.35 }, // 船着き場の柱
  { x: -72, z: 30, r: 0.6 }, { x: 72, z: 31.5, r: 0.6 }, { x: 81, z: 60, r: 0.6 },
  { x: -82.5, z: 72, r: 0.6 }, { x: 63, z: 99, r: 0.6 }, { x: 18, z: 105, r: 0.6 },
  { x: -24, z: 114, r: 0.6 }, { x: 81, z: 114, r: 0.8 }, // 外側の木・岩
  // 位置だけLAYOUT_K倍（半径不変）。ルミ版は必要なものだけ残すため、
  // 残した固定の木・岩の障害物だけを残し、装飾小物（屋台・ベンチ・木箱・
  // 樽・ランタン・看板・桟橋ランプ・船着き場の柱）の障害物は外す。
].filter((o) => !LUMI_MODE
    || [[-39,25.5],[-48,48],[48,24],[-72,30],[81,60],[18,105],[81,114]].some(([kx, kz]) => o.x === kx && o.z === kz))
  .map((o) => ({ x: o.x * LAYOUT_K, z: o.z * LAYOUT_K, r: o.r }));
const PLAYER_RADIUS = 0.38;
let OBSTACLES = [];
// 船が乗り上げられない陸地（見た目の桟橋・島土台に船体半径分の余白）。
// 桟橋デッキ x±17/z-1.2..5.2、砂地 x±20.5/z4.25..27.75 が見た目。
const BOAT_RADIUS = 1.2;
let LAND_RECTS = [];
// 海上の固定障害物（灯台の岩場・無人島）。船はここにも乗り上げられない
const SEA_OBSTACLES = [
  { x: -60, z: -260, r: 11 }, // 無人島（島拡大で旧位置が星屑島と重なるため開けた海へ）
  { x: 155, z: -145, r: 4.5 }, // 灯台の岩場（旧位置の2.5倍）
];
// 通常海域（旧 x±360 / z-420..300 を中心展開と同じ2.5倍に拡張）
const SEA_BOUNDS = LUMI_MODE
  ? { minX: -170, maxX: 170, minZ: -170, maxZ: 200 } // ルミ版は島周辺だけ
  : { minX: -900, maxX: 900, minZ: -1050, maxZ: 750 };
function rebuildWorld() {
  // ルミ版はよりみち島1つだけ（管理者追加島・追加魚も取り込まない）
  const sourceIslands = LUMI_MODE
    ? BUILTIN_ISLANDS.filter((i) => i.id === 'home')
    : BUILTIN_ISLANDS.concat(customIslands);
  ISLANDS = sourceIslands.map((isl) => ({
    ...isl,
    fish: (isl.fish || []).concat(LUMI_MODE ? [] : (customFish[isl.id] || [])),
    pondFish: (isl.pondFish && isl.pondFish.length)
      ? isl.pondFish
      : (POND_FISH_BY_ISLAND[isl.id] || DEFAULT_POND_FISH),
  }));
  WALK_RECTS = [];
  OBSTACLES = [];
  LAND_RECTS = [];
  for (const isl of ISLANDS) {
    WALK_RECTS.push({ island: isl.id, pier: true, minX: isl.ox - 46.5 * LAYOUT_K, maxX: isl.ox + 46.5 * LAYOUT_K, minZ: isl.oz - 0.6 * LAYOUT_K, maxZ: isl.oz + 15 * LAYOUT_K });
    WALK_RECTS.push({ island: isl.id, pier: false, minX: isl.ox + WALK_LOCAL.minX, maxX: isl.ox + WALK_LOCAL.maxX, minZ: isl.oz + WALK_LOCAL.minZ, maxZ: isl.oz + WALK_LOCAL.maxZ });
    for (const o of OBSTACLES_LOCAL) OBSTACLES.push({ x: isl.ox + o.x, z: isl.oz + o.z, r: o.r });
    for (const [pk, px, pz, pr] of (ISLAND_FEATURE_PROPS[isl.id] || [])) {
      if (LUMI_MODE && (pk === 'pillar' || pk === 'arch')) continue; // ルミ版は柱・アーチなし
      // 表は原文のまま、当たり判定位置だけLAYOUT_K倍（半径・高さ不変）
      if (pr > 0) OBSTACLES.push({ x: isl.ox + px * LAYOUT_K, z: isl.oz + pz * LAYOUT_K, r: pr });
    }
    for (const [tx, tz] of scatterTreeSpots(isl.id)) {
      OBSTACLES.push({ x: isl.ox + tx, z: isl.oz + tz, r: 0.55 });
    }
    for (const o of villageObstacleCircles(isl.id)) {
      OBSTACLES.push({ x: isl.ox + o.x, z: isl.oz + o.z, r: o.r });
    }
    LAND_RECTS.push({ island: isl.id, minX: isl.ox - 51.6 * LAYOUT_K - BOAT_RADIUS, maxX: isl.ox + 51.6 * LAYOUT_K + BOAT_RADIUS, minZ: isl.oz - 4.2 * LAYOUT_K - BOAT_RADIUS, maxZ: isl.oz + 16.2 * LAYOUT_K + BOAT_RADIUS });
    LAND_RECTS.push({ island: isl.id, minX: isl.ox - 100.5 * LAYOUT_K - BOAT_RADIUS, maxX: isl.ox + 100.5 * LAYOUT_K + BOAT_RADIUS, minZ: isl.oz + 10.5 * LAYOUT_K - BOAT_RADIUS, maxZ: isl.oz + 136.5 * LAYOUT_K + BOAT_RADIUS });
  }
  // 水中ゾーン（島一覧には無いが歩行範囲だけ共有する。ルミ版は無効）
  if (!LUMI_MODE) WALK_RECTS.push({
    island: DEEP_ISLAND.id, pier: false,
    minX: DEEP_ISLAND.ox - 34, maxX: DEEP_ISLAND.ox + 34,
    minZ: DEEP_ISLAND.oz - 24, maxZ: DEEP_ISLAND.oz + 24,
  });
  // 深海エリア（公開。歩行範囲は足場まわり。ルミ版は無効）
  if (!LUMI_MODE) WALK_RECTS.push({
    island: ABYSS_ISLAND.id, pier: false,
    minX: ABYSS_ISLAND.ox - 34, maxX: ABYSS_ISLAND.ox + 34,
    minZ: ABYSS_ISLAND.oz - 24, maxZ: ABYSS_ISLAND.oz + 24,
  });
  if (!LUMI_MODE) OBSTACLES.push(
    { x: ABYSS_ISLAND.ox - 12, z: ABYSS_ISLAND.oz - 2, r: 1.2 },
    { x: ABYSS_ISLAND.ox + 12, z: ABYSS_ISLAND.oz, r: 1.3 },
    { x: ABYSS_ISLAND.ox - 10, z: ABYSS_ISLAND.oz + 14, r: 1.0 },
    { x: ABYSS_ISLAND.ox + 10, z: ABYSS_ISLAND.oz + 15, r: 1.0 },
  );
  if (!LUMI_MODE) OBSTACLES.push(
    { x: DEEP_ALTAR.x, z: DEEP_ALTAR.z, r: 1.7 }, // 祭壇
    { x: DEEP_ISLAND.ox - 12, z: DEEP_ISLAND.oz - 8, r: 1.1 },
    { x: DEEP_ISLAND.ox + 13, z: DEEP_ISLAND.oz - 6, r: 1.3 },
    { x: DEEP_ISLAND.ox - 18, z: DEEP_ISLAND.oz + 8, r: 1.0 },
    { x: DEEP_ISLAND.ox + 17, z: DEEP_ISLAND.oz + 10, r: 1.0 },
    { x: DEEP_ISLAND.ox - 7, z: DEEP_ISLAND.oz + 18, r: 0.9 },
    { x: DEEP_ISLAND.ox + 9, z: DEEP_ISLAND.oz + 19, r: 0.9 },
  );
}
rebuildWorld();
const MAX_MOVE_SPEED = LUMI_MODE ? 8.6 : 10.6; // units/sec（走行＋猶予。ルミ版は走り7.2想定、コイン版は走行9.0）
// 管理者Fly（姿が見えたまま飛ぶ。スペクテーターとは別）
// 水平速度・上昇速度・最大浮上高さ（地形からの高さ）の上限
const FLY_MAX_SPEED = 34;
const FLY_MAX_RISE = 14;
const FLY_MAX_Y = 60;
const FLY_BOUNDS = LUMI_MODE
  ? { minX: -170, maxX: 170, minZ: -170, maxZ: 200 } // ルミ版は縮小した島周辺だけ（SEA_BOUNDSと同じ）
  : { minX: -1300, maxX: 1300, minZ: -1050, maxZ: 2050 }; // ポータル海域まで（管理者Fly用）
function inRect(x, z, r) {
  return x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ;
}
function inWalkArea(x, z) {
  return WALK_RECTS.some((r) => inRect(x, z, r));
}
// 位置が属する島（歩行範囲内のみ）。桟橋の上なら pier=true
function islandAt(x, z) {
  const r = WALK_RECTS.find((rect) => inRect(x, z, rect));
  return r ? { island: islandById(r.island), pier: r.pier } : null;
}
function islandAtPier(x, z) {
  const hit = islandAt(x, z);
  return hit && hit.pier ? hit.island : null;
}
// 和集合の中で最も近い点へクランプ（海や範囲外へ出さない）
function clampToWalkArea(x, z) {
  // 極端な座標（1e308等）では距離の2乗がInfinityになり最近傍判定が
  // 壊れるため、ワールド範囲より十分広い±3000へ先にクランプする
  x = Number.isFinite(x) ? Math.max(-3000, Math.min(3000, x)) : 0;
  z = Number.isFinite(z) ? Math.max(-3000, Math.min(3000, z)) : 0;
  if (inWalkArea(x, z)) return { x, z };
  let best = null;
  for (const r of WALK_RECTS) {
    const cx = Math.max(r.minX, Math.min(r.maxX, x));
    const cz = Math.max(r.minZ, Math.min(r.maxZ, z));
    const d = (cx - x) ** 2 + (cz - z) ** 2;
    if (!best || d < best.d) best = { x: cx, z: cz, d };
  }
  return { x: best.x, z: best.z };
}
// 障害物の空間グリッド（建物追加で数が増えたため、近傍だけを調べる）。
// OBSTACLES配列が差し替わったら自動で作り直す。判定結果は全走査と同一。
let obstacleGrid = null;
let obstacleGridSource = null;
function obstaclesNear(x, z) {
  if (obstacleGridSource !== OBSTACLES) {
    obstacleGrid = new Map();
    for (const o of OBSTACLES) {
      const reach = o.r + PLAYER_RADIUS + 0.5;
      const x0 = Math.floor((o.x - reach) / 8), x1 = Math.floor((o.x + reach) / 8);
      const z0 = Math.floor((o.z - reach) / 8), z1 = Math.floor((o.z + reach) / 8);
      for (let gx = x0; gx <= x1; gx++) {
        for (let gz = z0; gz <= z1; gz++) {
          const key = gx + ',' + gz;
          if (!obstacleGrid.has(key)) obstacleGrid.set(key, []);
          obstacleGrid.get(key).push(o);
        }
      }
    }
    obstacleGridSource = OBSTACLES;
  }
  return obstacleGrid.get(Math.floor(x / 8) + ',' + Math.floor(z / 8)) || [];
}
function insideObstacle(x, z) {
  return obstaclesNear(x, z).some((o) => Math.hypot(x - o.x, z - o.z) < o.r + PLAYER_RADIUS - 1e-6);
}
// 障害物の外へ押し戻す（複数回回して重なった障害物でも抜ける）
function pushOutObstacles(x, z) {
  for (let iter = 0; iter < 4; iter++) {
    let pushed = false;
    for (const o of obstaclesNear(x, z)) {
      const dx = x - o.x, dz = z - o.z;
      const d = Math.hypot(dx, dz);
      const min = o.r + PLAYER_RADIUS;
      if (d < min) {
        if (d < 0.001) { x = o.x + min; }
        else { x = o.x + (dx / d) * min; z = o.z + (dz / d) * min; }
        pushed = true;
      }
    }
    if (!pushed) break;
  }
  return { x, z };
}
// 地形の勾配（高さが増える向き）。急斜面の滑り降り・等高線沿い移動に使う
function terrainGradientAt(x, z) {
  const hit = islandAt(x, z);
  if (!hit) return { x: 0, z: 0 };
  const isl = hit.island;
  const lx = x - isl.ox, lz = z - isl.oz;
  const e = 0.35;
  return {
    x: (terrainHeightForIsland(isl, lx + e, lz) - terrainHeightForIsland(isl, lx - e, lz)) / (2 * e),
    z: (terrainHeightForIsland(isl, lx, lz + e) - terrainHeightForIsland(isl, lx, lz - e)) / (2 * e),
  };
}
function walkableSpot(from, pos) {
  if (!inWalkArea(pos.x, pos.z)) return false;
  if (insideObstacle(pos.x, pos.z)) return false;
  if (inPond(pos.x, pos.z)) return false; // 池には入れない（岸で止まる）
  const hit = islandAt(from.x, from.z) || islandAt(pos.x, pos.z);
  const isl = hit && hit.island;
  const heightAt = (pt) => (isl
    ? terrainHeightForIsland(isl, pt.x - isl.ox, pt.z - isl.oz)
    : terrainHeightAt(pt.x, pt.z));
  const dist = Math.hypot(pos.x - from.x, pos.z - from.z);
  const rise = heightAt(pos) - heightAt(from);
  // 登りだけを制限する。下りは急でも滑り降りられるようにしないと、
  // 岩山の斜面や崖際に入り込んだときに全方向が塞がれてハマる。
  if (rise > MAX_SLOPE * dist + 0.01) return false;
  return true;
}
// 歩行移動の解決（サーバー・クライアント同一ロジック）。
// 入力方向そのまま→少しずらした方向→等高線沿い→滑り降りる方向、の
// 候補を評価し、入力方向への前進を優先しつつ、進めないときは横へ滑る
// 候補を選ぶ。歩行範囲の端や障害物・急斜面に押し付けられても
// その場に固まらず、斜面沿い／下り方向へ抜けられる。
function resolveWalkMove(from, to) {
  const dx = to.x - from.x, dz = to.z - from.z;
  const dist = Math.hypot(dx, dz);
  const settle = (raw) => {
    let pos = clampToWalkArea(raw.x, raw.z);
    pos = pushOutObstacles(pos.x, pos.z);
    pos = clampToWalkArea(pos.x, pos.z);
    if (!walkableSpot(from, pos)) {
      // クランプで障害物へ戻された場合はもう一度押し戻して範囲確認
      const again = pushOutObstacles(pos.x, pos.z);
      if (walkableSpot(from, again)) return again;
      return null;
    }
    return pos;
  };
  if (dist < 1e-6) {
    // 障害物・池の中など不正な位置にいたら外へ押し戻す（脱出用）
    if (insideObstacle(from.x, from.z) || inPond(from.x, from.z)) {
      return settle(from) || { x: from.x, z: from.z };
    }
    return { x: from.x, z: from.z };
  }
  const ux = dx / dist, uz = dz / dist;
  const raws = [to, { x: to.x, z: from.z }, { x: from.x, z: to.z }];
  const base = Math.atan2(dz, dx);
  for (const offDeg of [20, -20, 40, -40, 65, -65, 90, -90]) {
    const a = base + offDeg * Math.PI / 180;
    for (const scale of [1, 0.65, 0.35]) {
      raws.push({
        x: from.x + Math.cos(a) * dist * scale,
        z: from.z + Math.sin(a) * dist * scale,
      });
    }
  }
  // 急斜面では等高線沿いと滑り降りる方向も候補にする
  const grad = terrainGradientAt(from.x, from.z);
  const gradMag = Math.hypot(grad.x, grad.z);
  let downhill = null;
  if (gradMag > 0.05) {
    const gx = grad.x / gradMag, gz = grad.z / gradMag;
    downhill = { x: -gx, z: -gz };
    // 入力方向を等高線へ射影した向き（斜面沿いに滑る）
    const along = ux * gx + uz * gz;
    let cx = ux - along * gx, cz = uz - along * gz;
    const cl = Math.hypot(cx, cz);
    if (cl > 0.05) {
      cx /= cl; cz /= cl;
      raws.push({ x: from.x + cx * dist, z: from.z + cz * dist });
      raws.push({ x: from.x - cx * dist, z: from.z - cz * dist });
    }
    if (gradMag > MAX_SLOPE) {
      raws.push({ x: from.x + downhill.x * dist, z: from.z + downhill.z * dist });
      const mixX = ux * 0.5 + downhill.x * 0.85;
      const mixZ = uz * 0.5 + downhill.z * 0.85;
      const mixLen = Math.hypot(mixX, mixZ) || 1;
      raws.push({
        x: from.x + (mixX / mixLen) * dist,
        z: from.z + (mixZ / mixLen) * dist,
      });
    }
  }
  const fromInvalid = insideObstacle(from.x, from.z) || inPond(from.x, from.z);
  const maxMoved = fromInvalid ? Math.max(dist * 1.5, 1.4) : dist * 1.35 + 0.05;
  let best = null, bestScore = Infinity;
  const seen = new Set();
  for (const raw of raws) {
    const pos = settle(raw);
    if (!pos) continue;
    const key = `${Math.round(pos.x * 200)},${Math.round(pos.z * 200)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const mx = pos.x - from.x, mz = pos.z - from.z;
    const moved = Math.hypot(mx, mz);
    if (moved > maxMoved) continue;
    const progress = mx * ux + mz * uz;
    const lateral = Math.abs(mx * uz - mz * ux);
    let score = -progress * 1.4 + lateral * 0.55 - Math.min(moved, dist) * 0.25;
    if (moved < 0.01) score += dist * 0.8; // 止まる候補は最後の手段
    // 急斜面で下り方向へ抜ける候補は、止まるより優先する
    if (downhill && gradMag > MAX_SLOPE
        && mx * downhill.x + mz * downhill.z > moved * 0.6) {
      score -= dist * 0.7;
    }
    if (score < bestScore) { bestScore = score; best = pos; }
  }
  return best || { x: from.x, z: from.z };
}
// 船が浮いていられる海上か（陸地・岩場・無人島・世界の端を除く）
function isSea(x, z) {
  if (x < SEA_BOUNDS.minX || x > SEA_BOUNDS.maxX
      || z < SEA_BOUNDS.minZ || z > SEA_BOUNDS.maxZ) return false;
  if (LAND_RECTS.some((r) => inRect(x, z, r))) return false;
  if (SEA_OBSTACLES.some((o) => Math.hypot(x - o.x, z - o.z) < o.r + BOAT_RADIUS)) return false;
  return true;
}
// 水面の判定（釣り用）: ため池か海か。陸地（桟橋・島の土台）なら null
function waterAt(x, z) {
  if (inDeepZone(x, z)) return null; // 水中では釣れない
  if (inAbyssZone(x, z)) {
    // 深海: 足場の外は深海の水面（深海魚プール）
    if (x >= ABYSS_PLATFORM.minX && x <= ABYSS_PLATFORM.maxX
        && z >= ABYSS_PLATFORM.minZ && z <= ABYSS_PLATFORM.maxZ) return null;
    return { kind: 'abyss', island: ABYSS_ISLAND, y: 0.12 };
  }
  const pond = pondEllipse(x, z);
  if (pond) return { kind: 'pond', island: pond.island, y: POND_WATER_Y };
  for (const isl of ISLANDS) {
    const lx = x - isl.ox, lz = z - isl.oz;
    if (lx >= -51.6 * LAYOUT_K && lx <= 51.6 * LAYOUT_K
      && lz >= -4.2 * LAYOUT_K && lz <= 16.2 * LAYOUT_K) return null; // 桟橋
    if (lx >= -100.5 * LAYOUT_K && lx <= 100.5 * LAYOUT_K
      && lz >= 10.5 * LAYOUT_K && lz <= 136.5 * LAYOUT_K) return null; // 島の土台
  }
  if (x < SEA_BOUNDS.minX || x > SEA_BOUNDS.maxX
      || z < SEA_BOUNDS.minZ || z > SEA_BOUNDS.maxZ) {
    // ポータル島の周りの海だけは釣り用に水面として扱う（船は航行不可のまま）
    const nearPortal = ISLANDS.some((isl) => isl.portal
      && Math.abs(x - isl.ox) <= 165 && z >= isl.oz - 105 && z <= isl.oz + 195);
    if (!nearPortal) return null;
  }
  if (SEA_OBSTACLES.some((o) => Math.hypot(x - o.x, z - o.z) < o.r)) return null;
  return { kind: 'sea', island: null, y: 0.12 };
}
// キャスト先の探索（クライアントと同一）: 向いている方向を中心に角度と
// 距離を少しずつずらして、水に落ちる位置を探す。水が無ければ null。
function findCastTarget(px, pz, rotY, power) {
  rotY = normalizeAngle(rotY); // 巨大な向き申告でも三角関数が壊れないように
  power = Number.isFinite(Number(power))
    ? Math.max(0, Math.min(100, Number(power))) : 50;
  const intended = 3.5 + (power / 100) * 7;
  const dists = [];
  for (let d = intended; d >= 2.2; d -= 0.75) dists.push(d);
  dists.push(intended + 0.75);
  let best = null;
  // ルミ版は島が小さく海岸が近い反面、向きが海と逆だとボタンが有効に
  // ならず「海で釣れない」と感じるため、全方向から最寄りの水面を探す。
  // コイン版は従来通り前方±80度だけ（挙動不変）。
  const offDegs = LUMI_MODE
    ? [0, 10, -10, 20, -20, 35, -35, 55, -55, 80, -80,
      100, -100, 125, -125, 150, -150, 180]
    : [0, 10, -10, 20, -20, 35, -35, 55, -55, 80, -80];
  for (const offDeg of offDegs) {
    const a = rotY + offDeg * Math.PI / 180;
    const dx = -Math.sin(a), dz = -Math.cos(a);
    for (const d of dists) {
      const x = px + dx * d, z = pz + dz * d;
      const w = waterAt(x, z);
      if (!w) continue;
      const score = Math.abs(d - intended) + Math.abs(offDeg) * 0.06;
      if (!best || score < best.score) {
        best = { x, z, y: w.y, kind: w.kind, island: w.island, score };
      }
    }
  }
  if (!best) return null;
  return {
    x: Math.round(best.x * 100) / 100,
    z: Math.round(best.z * 100) / 100,
    y: best.y, kind: best.kind,
    islandId: best.island ? best.island.id : null,
  };
}
// 船の移動解決: 目標→xのみ→zのみ→元の位置（海岸沿いに滑れる）
function resolveBoatMove(from, to) {
  const candidates = [to, { x: to.x, z: from.z }, { x: from.x, z: to.z }, from];
  for (const c of candidates) {
    const x = Math.max(SEA_BOUNDS.minX, Math.min(SEA_BOUNDS.maxX, c.x));
    const z = Math.max(SEA_BOUNDS.minZ, Math.min(SEA_BOUNDS.maxZ, c.z));
    if (isSea(x, z)) return { x, z, blocked: x !== to.x || z !== to.z };
  }
  return { x: from.x, z: from.z, blocked: true };
}
// 一番近い島の船着き場（下船・切断時の戻り先）
function nearestDockIsland(x, z) {
  let best = null, bestD = Infinity;
  for (const isl of ISLANDS) {
    const d = dockPoint(isl);
    const dist = Math.hypot(x - d.x, z - d.z);
    if (dist < bestD) { bestD = dist; best = isl; }
  }
  return best ? { island: best, dist: bestD } : null;
}
// 一番近い島の海岸までの距離（下船判定用。クライアントと同一ロジック）
function rectDist(x, z, r) {
  const dx = Math.max(r.minX - x, 0, x - r.maxX);
  const dz = Math.max(r.minZ - z, 0, z - r.maxZ);
  return Math.hypot(dx, dz);
}
function nearestCoastIsland(x, z) {
  let best = null, bestD = Infinity;
  for (const r of LAND_RECTS) {
    const dist = rectDist(x, z, r);
    if (dist < bestD) { bestD = dist; best = islandById(r.island); }
  }
  return best ? { island: best, dist: bestD } : null;
}
// 下船位置: 船に近い、その島の歩行範囲内の点（障害物の中は避ける）。
// 海岸のどこからでも降りられるが、崖スカートの急斜面の途中ではなく
// 低い砂地に降りるよう、高さにペナルティを付けて探索する。
function landingPoint(island, bx, bz) {
  const rects = WALK_RECTS.filter((r) => r.island === island.id);
  let base = null, baseD = Infinity;
  for (const r of rects) {
    const cx = Math.max(r.minX, Math.min(r.maxX, bx));
    const cz = Math.max(r.minZ, Math.min(r.maxZ, bz));
    const d = Math.hypot(cx - bx, cz - bz);
    if (d < baseD) { baseD = d; base = { x: cx, z: cz }; }
  }
  if (!base) return disembarkPoint(island);
  let best = null, bestScore = Infinity;
  for (let dx = -6; dx <= 6.001; dx += 0.5) {
    for (let dz = -6; dz <= 6.001; dz += 0.5) {
      const x = base.x + dx, z = base.z + dz;
      // 端ぎりぎりではなく少し内側に降りる
      if (!rects.some((r) => x >= r.minX + 0.35 && x <= r.maxX - 0.35
        && z >= r.minZ + 0.35 && z <= r.maxZ - 0.35)) continue;
      if (insideObstacle(x, z) || inPond(x, z)) continue;
      const h = terrainHeightLocal(x - island.ox, z - island.oz, island.id);
      const score = Math.hypot(x - bx, z - bz) + Math.hypot(dx, dz) * 0.5
        + Math.max(0, h) * 2;
      if (score < bestScore) { bestScore = score; best = { x, z }; }
    }
  }
  return best || disembarkPoint(island);
}
const BOAT_MAX_PASSENGERS = 3; // 運転手＋同乗3人まで
const BOAT_BOARD_DIST = 12; // 同乗できる距離（プレイヤーから船まで。場所は問わない）
const BOAT_DOCK_DIST = 10; // 下船できる島の海岸（陸地矩形）までの距離。船着き場の一点だけだと
// 海岸に着いても降りられないため、島の周りどこでも降りられるようにする
// 同乗者の座席オフセット（船ローカル。船首=-z、運転手は原点）
const BOAT_SEATS = [{ x: -0.55, z: 0.95 }, { x: 0.55, z: 0.95 }, { x: 0, z: 1.75 }];
function seatPosition(boat, index) {
  const seat = BOAT_SEATS[Math.min(index, BOAT_SEATS.length - 1)];
  const cos = Math.cos(boat.rotY), sin = Math.sin(boat.rotY);
  return {
    x: boat.x + seat.x * cos + seat.z * sin,
    z: boat.z - seat.x * sin + seat.z * cos,
  };
}
function normalizeAngle(a) {
  // 巨大値（1e308等）でも止まらないよう剰余演算で正規化する。
  // NaN/Infinityは0に落とす（向きが壊れたまま残らないように）。
  const n = Number(a);
  if (!Number.isFinite(n)) return 0;
  let r = n % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  else if (r < -Math.PI) r += Math.PI * 2;
  return r;
}
function allFishDefs() {
  const base = ISLANDS.flatMap((isl) => isl.fish.concat(isl.pondFish || []));
  return LUMI_MODE ? base : base.concat(ABYSS_FISH);
}
function worldDef() {
  return {
    version: worldVersion, islands: ISLANDS, catalog: catalogDef(),
    mode: FISHING_MODE, currency: CURRENCY_NAME,
    features: {
      boats: !LUMI_MODE, portal: !LUMI_MODE, abyss: !LUMI_MODE,
      giant: !LUMI_MODE, enchant: !LUMI_MODE, auto: !LUMI_MODE,
    },
    weather: weatherAt(),
    tide: tideAt(),
    shadow: {
      slotMs: SHADOW_SLOT_MS, luck: SHADOW_LUCK, lure: SHADOW_LURE,
      radius: SHADOW_RADIUS,
      spots: ISLANDS.map((isl) => shadowSpotAt(isl)),
    },
    npcs: npcDefs(),
    abyss: LUMI_MODE ? null : {
      vortex: ABYSS_VORTEX, buoy: ABYSS_VORTEX, // buoyは旧クライアント互換
      island: ABYSS_ISLAND, fish: ABYSS_FISH,
    },
  };
}

// ---- 天候（全員同期。3分スロットを時刻から決定的に決める） ----
// クライアントも同じ式で計算するので、サーバー配信なしでも全員同じ天候になる。
// 効果はキャスト時にサーバーが加算する（水中・深海では無効）。
const WEATHERS = {
  sunny: { id: 'sunny', name: '晴れ', icon: '☀️', luck: 0, lure: 0 },
  cloudy: { id: 'cloudy', name: '曇り', icon: '☁️', luck: 5, lure: 0 },
  rain: { id: 'rain', name: '雨', icon: '🌧️', luck: 15, lure: 5 },
  storm: { id: 'storm', name: '嵐', icon: '⛈️', luck: 35, lure: 0 },
  fog: { id: 'fog', name: '霧', icon: '🌫️', luck: 5, lure: 15 },
};
const WEATHER_SLOT_MS = 3 * 60 * 1000;
function weatherAt(now = Date.now()) {
  const forced = (process.env.FISHING_WEATHER || '').trim();
  const slot = Math.floor(now / WEATHER_SLOT_MS);
  let id = forced;
  if (!WEATHERS[id]) {
    let h = (slot * 2654435761) >>> 0;
    h ^= h >> 13; h = (h * 2246822519) >>> 0; h ^= h >> 15;
    const r = (h >>> 0) / 4294967296;
    id = r < 0.45 ? 'sunny' : r < 0.70 ? 'cloudy'
      : r < 0.88 ? 'rain' : r < 0.95 ? 'fog' : 'storm';
  }
  return { ...WEATHERS[id], endsAt: (slot + 1) * WEATHER_SLOT_MS };
}

// ---- 潮の満ち引き（昼夜12分周期に連動。全員同期・決定的） ----
// 3分ごとに満潮→下げ潮→干潮→上げ潮。海だけに効き、ため池・深海・
// 水中では無効。平均Luck+3.75・平均Lure+6.25で、天候（平均Luck約+6.7）
// より控えめ。満潮Luck+10でも期待値はLuck0比で約+5〜10%（3分間だけ）。
const DAY_CYCLE_MS = 12 * 60 * 1000;
const TIDES = [
  { id: 'high', name: '満潮', icon: '🌊', luck: 10, lure: 0 },
  { id: 'ebb', name: '下げ潮', icon: '🌊', luck: 0, lure: 10 },
  { id: 'low', name: '干潮', icon: '🏖️', luck: 0, lure: 0 },
  { id: 'flood', name: '上げ潮', icon: '🌊', luck: 5, lure: 5 },
];
function tideAt(now = Date.now()) {
  const slotMs = DAY_CYCLE_MS / 4;
  const slot = Math.floor(now / slotMs);
  const tide = TIDES[((slot % 4) + 4) % 4];
  return { ...tide, endsAt: (slot + 1) * slotMs };
}

// ---- 魚影ポイント（島ごとに1か所。4分ごとに決定的に移動） ----
// 水面に魚影と波紋が見え、ウキが半径内に入るとLuck+15・Lure+10
// （雨のLuck+15と同程度。そのキャストの期待値はLuck0比約+8〜13%）。
// 候補は全島共通のローカル配置で、海岸・桟橋・池の岸から届く場所だけ。
// クライアントも同じ式で位置を計算するので常時通信は増えない。
// オート釣りではボーナス無効（放置で魚影を稼げない）。
const SHADOW_SLOT_MS = 4 * 60 * 1000;
const SHADOW_LUCK = 15;
const SHADOW_LURE = 10;
const SHADOW_RADIUS = 4.5;
const SHADOW_CANDIDATES = [
  { x: -42, z: -7, kind: 'sea' }, { x: -21, z: -7.5, kind: 'sea' },
  { x: 0, z: -8, kind: 'sea' }, { x: 21, z: -7.5, kind: 'sea' },
  { x: 42, z: -7, kind: 'sea' },
  { x: 106, z: 30, kind: 'sea' }, { x: 106.5, z: 72, kind: 'sea' },
  { x: 106, z: 114, kind: 'sea' },
  { x: -106, z: 30, kind: 'sea' }, { x: -106.5, z: 72, kind: 'sea' },
  { x: -106, z: 114, kind: 'sea' },
  { x: -60, z: 143, kind: 'sea' }, { x: 0, z: 143.5, kind: 'sea' },
  { x: 60, z: 143, kind: 'sea' },
  { x: -63, z: 94.5, kind: 'pond' }, { x: -49.5, z: 103.5, kind: 'pond' },
].map((c) => ({ x: c.x * LAYOUT_K, z: c.z * LAYOUT_K, kind: c.kind }));
function shadowSpotAt(island, now = Date.now()) {
  if (!island) return null;
  const slot = Math.floor(now / SHADOW_SLOT_MS);
  let h = (slot * 2654435761) >>> 0;
  const id = String(island.id || '');
  for (let i = 0; i < id.length; i++) {
    h = ((h ^ id.charCodeAt(i)) * 16777619) >>> 0;
  }
  h ^= h >> 13; h = (h * 2246822519) >>> 0; h ^= h >> 15;
  const cand = SHADOW_CANDIDATES[h % SHADOW_CANDIDATES.length];
  return {
    islandId: island.id,
    x: island.ox + cand.x, z: island.oz + cand.z,
    y: cand.kind === 'pond' ? POND_WATER_Y : 0.12,
    kind: cand.kind, radius: SHADOW_RADIUS,
    endsAt: (slot + 1) * SHADOW_SLOT_MS,
  };
}
function shadowHit(island, x, z, kind, now = Date.now()) {
  const spot = shadowSpotAt(island, now);
  if (!spot || spot.kind !== kind) return null;
  return Math.hypot(x - spot.x, z - spot.z) <= SHADOW_RADIUS ? spot : null;
}

// ---- 住人NPC（各島1〜2人。商人とは別。位置・セリフは全員同じ） ----
// quest=true の住人は小クエストの受注先にもなる。
const NPC_TABLE = {
  home: [
    { name: '釣り人げん', role: 'ベテラン釣り人', color: '#7d5a3a', hat: '#e8d9a0', x: 8, z: 12, quest: true,
      lines: ['桟橋の先は魚影が濃いぞ。遠くへ投げるほど良い魚が来るってもんだ。',
        '雨の日は魚の警戒が緩む。いいのが寄ってくるよ。',
        '大事な魚はバッグで🔒付けとけ。間違えて売っちまう前にさ。',
        '腰がね、雨の前日だけ疼くんだ。今日は平気だよ。'] },
    { name: 'みなと', role: '港の子', color: '#55a8d8', hat: '#ffffff', x: -6, z: 16, quest: false,
      lines: ['沖の南東に深海の渦があるんだって！船で近づいて潜ると深海へ行けるらしいよ。',
        '霧の日はアタリが早いんだって。ほんとかな？',
        'ため池の錦鯉、朝いちばんが一番きれいだよ。',
        'ねえ、感電した魚って見たことある？ビリビリ光るんだって。'] },
  ],
  yunagi: [
    { name: '源三じい', role: '物知り', color: '#b3543f', hat: '#f2e3c2', x: 6, z: 14, quest: true,
      lines: ['夕凪タイはこの島の誇りじゃ。若い頃、一匹で三日食えた。',
        '嵐の日は大物が寄る。危ないが、釣り人にはご褒美じゃな。',
        '夕日が沈むと風が止む。あの静けさが好きでここに住んどる。'] },
  ],
  hoshikuzu: [
    { name: '研究員スバル', role: '研究員', color: '#3a3f7d', hat: '#9fe8ff', x: -8, z: 14, quest: true,
      lines: ['星屑プランクトン、餌にすると魚の寄りが全然違います。ぜひ試して。',
        'シーラカンスは生きている化石。釣れたら私にも見せてください。',
        '昨夜、流れ星を三つ見ました。願いごとは内緒です。'] },
  ],
  sango: [
    { name: '職人ルカ', role: 'サンゴ職人', color: '#e05a7d', hat: '#ffffff', x: 7, z: 15, quest: true,
      lines: ['珊瑚の竿は粘りが強いよ。引っ張り合いに負けない。',
        'ナポレオンフィッシュ、顔がでかいんだ。見たら笑うよ。',
        'この島の珊瑚は、朝と夕方で色が違って見えるんだ。'] },
  ],
  kazan: [
    { name: '鍛冶屋ゴウ', role: '鍛冶屋', color: '#8a3a2a', hat: '#ffd166', x: -7, z: 15, quest: true,
      lines: ['火山の竿は溶岩の熱を宿してる。握るとほんのり温かいぞ。',
        '池の火山錦鯉は滅多に出ない。狙うなら雨の日だな。',
        '溶岩変異の魚は熱いから、素手で持つなよ。まあ持てないけどな。'] },
  ],
  yuki: [
    { name: '猟師ユキノ', role: '猟師', color: '#5a8ab8', hat: '#ffffff', x: 6, z: 13, quest: true,
      lines: ['雪虫はいい餌だよ。寒い島の魚は、あれに弱いんだ。',
        'オヒョウは平たいくせに高く売れる。不思議だよね。',
        '凍結した魚、解凍したら普通に戻るのかな。いつも気になる。'] },
  ],
  sakura: [
    { name: '桜守サクラコ', role: '桜の番人', color: '#d86a9a', hat: '#ffe3ee', x: -6, z: 14, quest: true,
      lines: ['桜エビはこの島だけの餌。魚の寄りが段違いだよ。',
        '桜クマ魚を見た人は幸せになるって言い伝えがあるの。',
        '花びらが水面に落ちると、魚が寄ってくる気がするの。'] },
  ],
  kinoko: [
    { name: 'キノコ博士', role: '博士', color: '#a8543a', hat: '#f2e3c2', x: 7, z: 14, quest: true,
      lines: ['クロマグロは重さも値段も桁違いだよ。竿が折れるかと思った。',
        '霧の日はアタリが早い。きのこもよく育つし、いいことづくめだ。',
        '毒変異の魚は、見た目が一番きれいだったりするんだよね。'] },
  ],
  rai: [
    { name: 'ライ', role: '謎の人', color: '#4a4a8a', hat: '#ffd166', x: -7, z: 14, quest: true,
      lines: ['嵐の日は大物が寄る。雷の島では常識さ。',
        'シロワニ…あれは海の王者だ。',
        '感電の魚を釣ると、手が痺れる気がするんだ。気のせいかな。'] },
  ],
  ryu: [
    { name: '巫女リュウカ', role: '巫女', color: '#2f7d5a', hat: '#ffd166', x: 6, z: 14, quest: true,
      lines: ['この島には、滅多に見られない魚が二種類棲んでいます。',
        '深海の底にも、クマの気配がするとか…。',
        '竜の像は、昔からずっと海を見ています。何を待っているのでしょうね。'] },
  ],
  shonyu: [
    { name: '洞窟ガイド・ルミ', role: '洞窟ガイド', color: '#2a6b7d', hat: '#cfefff', x: 6, z: 14, quest: true,
      lines: ['南西の地下湖は静かで、大きな魚がゆっくり泳いでいるよ。',
        '鍾乳石は100年で数センチしか伸びないんだって。気が遠くなるね。',
        '洞窟の中は涼しいから、夏でも上着がいるよ。'] },
  ],
  sakyu: [
    { name: '隊商のハル', role: '隊商長', color: '#c98a3a', hat: '#f2e3c2', x: -7, z: 14, quest: true,
      lines: ['オアシスの水は冷たくて甘いんだ。魚もよく集まるよ。',
        '砂漠の夜は星がすごい。蜃気楼クラゲも見えるかもね。',
        'ラクダは三日水を飲まなくても平気なんだ。すごいだろう。'] },
  ],
  momiji: [
    { name: '歌人アキ', role: '歌人', color: '#b83a2f', hat: '#ffd166', x: 6, z: 14, quest: true,
      lines: ['紅葉が池に落ちると、魚が寄ってくる気がするの。',
        '秋マグロは脂がのって最高よ。釣れたら自慢してね。',
        '夕方の紅葉は燃えるみたいに赤いの。一度見てほしいな。'] },
  ],
  kyokko: [
    { name: '天文家ホクト', role: '天文家', color: '#2a5a8a', hat: '#63e6be', x: -7, z: 14, quest: true,
      lines: ['オーロラは太陽の風が作る光のカーテンなんだ。',
        '氷河湖の魚は冷たい水でゆっくり育つから大きいよ。',
        '今夜は極光が強いはず。釣りの合間に空も見てね。'] },
  ],
  iseki: [
    { name: '考古学者ミヤ', role: '考古学者', color: '#8a7a4a', hat: '#f2e3c2', x: 6, z: 14, quest: true,
      lines: ['この遺跡は千年以上前のものらしいよ。柱の文字はまだ読めないの。',
        '古代ザメは昔から姿が変わらないんだって。生きた化石だね。',
        '遺跡の泉は澄んでいて、錦鯉がよく見えるよ。'] },
  ],
  tenku: [
    { name: '雲の配達人ツバサ', role: '配達人', color: '#55a8d8', hat: '#ffffff', x: -7, z: 14, quest: true,
      lines: ['雲の池は空を映して真っ白なんだ。雲フナも真っ白だよ。',
        '天空クジラが雲の間を泳ぐのを見たことがあるよ。',
        'ここまで来た釣り人は滅多にいないよ。すごいね！'] },
  ],
};
const LUMI_NPC_LINES = {
  '釣り人げん': ['桟橋の先は魚影が濃いぞ。遠くへ投げるほど良い魚が来るってもんだ。',
    '雨の日は魚の警戒が緩む。いいのが寄ってくるよ。',
    '大事な魚はバッグで🔒付けとけ。間違えて売っちまう前にさ。',
    '腰がね、雨の前日だけ疼くんだ。今日は平気だよ。'],
  'みなと': ['ため池の錦鯉、朝いちばんが一番きれいだよ。',
    '霧の日はアタリが早いんだって。ほんとかな？',
    'ねえ、感電した魚って見たことある？ビリビリ光るんだって。',
    '魚を売るとルミがもらえるよ。竿を買うと、もっといい魚が釣れるんだって。'],
};
function npcDefs() {
  const out = [];
  for (const isl of ISLANDS) {
    const list = NPC_TABLE[isl.id] || [];
    list.forEach((n, i) => {
      out.push({
        id: `${isl.id}-npc${i}`, islandId: isl.id, name: n.name, role: n.role,
        color: n.color, hat: n.hat, x: isl.ox + n.x * ISLAND_SCALE, z: isl.oz + n.z * ISLAND_SCALE,
        quest: !!n.quest,
        lines: (LUMI_MODE && LUMI_NPC_LINES[n.name]) || n.lines,
      });
    });
  }
  return out;
}

// ---- ワールド定義の検証（不正な定義でクライアントを壊さない） ----
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function validHex(v, fallback) {
  return (typeof v === 'string' && HEX_RE.test(v)) ? v.toLowerCase() : fallback;
}
function validHexList(v, fallback) {
  if (!Array.isArray(v)) return fallback.slice();
  const out = v.filter((c) => typeof c === 'string' && HEX_RE.test(c))
    .slice(0, 6).map((c) => c.toLowerCase());
  return out.length ? out : fallback.slice();
}
const DEFAULT_THEME = {
  sand: '#e8d9a0', grass: '#69b96b', path: '#d9c9a3', pierWood: '#9a6b42', pierDark: '#77522f',
  leaves: ['#4e9e57', '#5da85f', '#74c476'], leafEmissive: '#000000',
  lamp: '#ffe9a8', stallRoofs: ['#55d6f5', '#ff8fa3'], stallLabels: ['魚買取・釣り具', '屋台'],
  flowers: ['#ff8fa3', '#ffd166', '#ffffff', '#b197fc'], rock: '#9aa5ad', glow: false,
};
function sanitizeTheme(raw) {
  const t = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const labels = Array.isArray(t.stallLabels) ? t.stallLabels : [];
  return {
    sand: validHex(t.sand, DEFAULT_THEME.sand),
    grass: validHex(t.grass, DEFAULT_THEME.grass),
    path: validHex(t.path, DEFAULT_THEME.path),
    pierWood: validHex(t.pierWood, DEFAULT_THEME.pierWood),
    pierDark: validHex(t.pierDark, DEFAULT_THEME.pierDark),
    leaves: validHexList(t.leaves, DEFAULT_THEME.leaves),
    leafEmissive: validHex(t.leafEmissive, DEFAULT_THEME.leafEmissive),
    lamp: validHex(t.lamp, DEFAULT_THEME.lamp),
    stallRoofs: validHexList(t.stallRoofs, DEFAULT_THEME.stallRoofs),
    stallLabels: [
      sanitizeText(labels[0], 12) || DEFAULT_THEME.stallLabels[0],
      sanitizeText(labels[1], 12) || DEFAULT_THEME.stallLabels[1],
    ],
    flowers: validHexList(t.flowers, DEFAULT_THEME.flowers),
    rock: validHex(t.rock, DEFAULT_THEME.rock),
    glow: t.glow === true,
  };
}
// 魚定義の検証。OKなら正規化した定義、NGなら {error}
function validateFishDef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '魚の定義が不正です' };
  const name = sanitizeText(raw.name, 20);
  if (!name) return { error: '魚の名前が必要です' };
  const value = Math.floor(Number(raw.value));
  if (!Number.isFinite(value) || value < 1 || value > 100000) {
    return { error: '魚の基本価格は1〜100000で指定してね' };
  }
  const weight = Number(raw.weight);
  if (!Number.isFinite(weight) || weight < 0.01 || weight > 100) {
    return { error: '魚の出現重みは0.01〜100で指定してね' };
  }
  const minCm = Math.floor(Number(raw.minCm));
  const maxCm = Math.floor(Number(raw.maxCm));
  if (!Number.isFinite(minCm) || !Number.isFinite(maxCm)
      || minCm < 1 || maxCm < minCm || maxCm > 2000) {
    return { error: '魚のサイズ範囲が不正です' };
  }
  const rarity = RARITIES.includes(raw.rarity) ? raw.rarity : null;
  if (!rarity) return { error: `レアリティは ${RARITIES.join('/')} のどれかで指定してね` };
  let weightCoef = Number(raw.weightCoef);
  if (!Number.isFinite(weightCoef)) weightCoef = 14;
  weightCoef = Math.max(0.1, Math.min(100, weightCoef));
  return {
    def: {
      name, value, weight, minCm, maxCm, rarity, weightCoef,
      color: validHex(raw.color, '#9fc6d8'),
      model: FISH_MODELS.includes(raw.model) ? raw.model : 'fish',
    },
  };
}
// 島定義の検証。opts.excludeId は更新時に自分自身との重なり判定を除くため
function validateIslandDef(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '島の定義が不正です' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) {
    return { error: '島IDは英小文字で始まる英数字・-_（2〜32文字）で指定してね' };
  }
  const name = sanitizeText(raw.name, 20);
  if (!name) return { error: '島の名前が必要です' };
  const ox = Number(raw.ox);
  const oz = Number(raw.oz);
  if (!Number.isFinite(ox) || !Number.isFinite(oz)
      || Math.abs(ox) > 1000 || oz < -1050 || oz > 750) {
    return { error: '島の座標は通常海域（x±1000 / z-1050..750）以内で指定してね' };
  }
  for (const isl of ISLANDS) {
    if (isl.id === opts.excludeId) continue;
    // 島のフットプリント（x±100.5 / z-4.2..136.5）が重ならないこと
    if (Math.abs(isl.ox - ox) < 215 && Math.abs(isl.oz - oz) < 155) {
      return { error: `${isl.name}と近すぎるよ（島同士が重ならない場所にしてね）` };
    }
  }
  let requiredLevel = Math.floor(Number(raw.requiredLevel));
  if (!Number.isFinite(requiredLevel)) requiredLevel = 1;
  requiredLevel = Math.max(1, Math.min(50, requiredLevel));
  const rawFish = Array.isArray(raw.fish) ? raw.fish : [];
  if (rawFish.length < 1 || rawFish.length > MAX_FISH_PER_ISLAND) {
    return { error: `魚は1〜${MAX_FISH_PER_ISLAND}種で指定してね` };
  }
  const fish = [];
  const names = new Set();
  for (const rf of rawFish) {
    const v = validateFishDef(rf);
    if (v.error) return v;
    if (names.has(v.def.name)) return { error: `魚の名前が重複してるよ: ${v.def.name}` };
    names.add(v.def.name);
    fish.push(v.def);
  }
  // ため池の魚（任意。未指定なら既定の淡水魚テーブル）
  let pondFish = null;
  if (raw.pondFish !== undefined && raw.pondFish !== null) {
    if (!Array.isArray(raw.pondFish) || raw.pondFish.length < 1
        || raw.pondFish.length > MAX_FISH_PER_ISLAND) {
      return { error: `pondFishは1〜${MAX_FISH_PER_ISLAND}種で指定してね` };
    }
    pondFish = [];
    for (const rf of raw.pondFish) {
      const v = validateFishDef(rf);
      if (v.error) return v;
      if (names.has(v.def.name)) return { error: `魚の名前が重複してるよ: ${v.def.name}` };
      names.add(v.def.name);
      pondFish.push(v.def);
    }
  }
  const shopV = validateShop(raw.shop, requiredLevel);
  if (shopV.error) return shopV;
  return {
    def: {
      id, name,
      icon: sanitizeText(raw.icon, 4) || '🏝',
      ox: Math.round(ox * 10) / 10, oz: Math.round(oz * 10) / 10,
      requiredLevel,
      merchant: sanitizeText(raw.merchant, 12) || '商人',
      merchantColor: validHex(raw.merchantColor, '#2f7d6b'),
      merchantHat: validHex(raw.merchantHat, '#ffd166'),
      desc: sanitizeText(raw.desc, 60) || '',
      pondLabel: sanitizeText(raw.pondLabel, 12) || 'ため池',
      shop: shopV.shop,
      theme: sanitizeTheme(raw.theme),
      fish,
      pondFish,
      worldVer: WORLD_VER,
    },
  };
}

const HOOK_WINDOW_MS = 1200;
const HOOK_GRACE_MS = 300;
// アタリ待ちの基準（Lure短縮前）。押さないと平均9.5秒かかる代わりに、
// Shake1回で平均2.1秒前倒しできるので、しっかり押せば旧仕様
// （基準2.5〜7秒・Shake平均0.75秒短縮）と同程度の約3.6秒でアタリが来る
const BITE_MIN_MS = Number(process.env.FISHING_BITE_MIN_MS || 5000);
const BITE_MAX_MS = Number(process.env.FISHING_BITE_MAX_MS || 14000);
const SHAKE_REDUCE_MIN_MS = 1700;
const SHAKE_REDUCE_RANGE_MS = 800;
const BODY_LIMIT = 4096;

// 変異: [名前, 価格倍率, 出現重み%]。倍率の昇順に並べる
// （鑑定の「1段階アップ」はこの順序で進む。宇宙が最上位）。
// 第2段階で紅葉・月光・極光・竜鱗・宇宙を追加し、全体の確率を
// 下げる方向に再配分した（幽霊が溶岩・虹色より出にくい逆転も解消。
// 出現重みは倍率が上がるほど単調に下がる）。
// 1つ目の期待倍率は約1.370倍（旧約1.395倍）。変異が付いた魚は
// 5%で2つ目も抽選され（同種重複なし、合計倍率は30倍上限）、
// 2つ目込みの実効期待倍率は約1.420倍（島の期待値は旧比約+1.7%）。
const VARIANTS = [
  ['なし', 1.0, 75.231],
  ['良型', 1.5, 9.6],
  ['泡', 2.0, 4.3],
  ['大物', 2.5, 3.0],
  ['感電', 2.8, 2.1],
  ['発光', 3.0, 1.4],
  ['凍結', 3.4, 1.0],
  ['毒', 3.8, 0.78],
  ['炎', 4.2, 0.6],
  ['桜', 4.6, 0.47],
  ['黄金', 5.0, 0.34],
  ['紅葉', 5.4, 0.29],
  ['結晶', 5.8, 0.24],
  ['影', 6.5, 0.17],
  ['星屑', 7.2, 0.13],
  ['幽霊', 8.2, 0.10],
  ['溶岩', 9.0, 0.08],
  ['虹色', 10.0, 0.06],
  ['月光', 11.0, 0.045],
  ['極光', 12.0, 0.032],
  ['竜鱗', 13.5, 0.02],
  ['宇宙', 15.0, 0.012],
];
// 変異の重複（最大2つ）。倍率は掛け算だが合計は30倍で頭打ち。
// 2つ目は「1つ目が変異あり」のときだけ5%で抽選する
// （全釣果の約1.24%、変異魚の20匹に1匹が二重変異になる）。
const MUTATION_TOTAL_CAP = 30;
const MUTATION_SECOND_RATE = 0.05;
const AUTO_MUTATION_CAP = 3; // オート制限抽選では合計倍率3倍まで
function variantByName(name) {
  return VARIANTS.find((v) => v[0] === name) || null;
}
// 変異名／{name}／VARIANTS要素の配列を、重複なし・最大2つ・
// 倍率降順のVARIANTS要素配列へ正規化する（'なし'と不明名は除く）
function normalizeMutations(input) {
  const names = (Array.isArray(input) ? input : [input]).map((x) => (
    typeof x === 'string' ? x
      : (Array.isArray(x) ? x[0] : (x && typeof x.name === 'string' ? x.name : null))));
  const out = [];
  for (const name of names) {
    if (!name || name === 'なし' || name === '通常') continue;
    const v = variantByName(name);
    if (v && !out.some((o) => o[0] === v[0])) out.push(v);
    if (out.length >= 2) break;
  }
  return out.sort((a, b) => b[1] - a[1]);
}
// 魚オブジェクトから変異一覧を取り出す。新形式は mutations 配列、
// 旧セーブ／旧バッグ記録は mutation（+mutation2）単体でも読める。
function fishMutationEntries(fish) {
  if (!fish || typeof fish !== 'object') return [];
  if (Array.isArray(fish.mutations) && fish.mutations.length) {
    const entries = normalizeMutations(fish.mutations);
    if (entries.length) return entries;
  }
  return normalizeMutations([
    fish.mutation || fish.variant,
    fish.mutation2 || fish.variant2,
  ]);
}
function mutationTotalMult(entries) {
  const list = normalizeMutations(entries || []);
  if (!list.length) return 1;
  return Math.min(MUTATION_TOTAL_CAP,
    list.reduce((prod, v) => prod * v[1], 1));
}
// 魚へ変異を書き込む（正本は mutations 配列。mutation/mutationMult 等の
// 旧フィールドも互換のため併記する。mutation は倍率の高い方、
// mutationMult は合計倍率（30倍上限）で、価格計算はこれを使う）
function applyMutationsToFish(fish, entries) {
  const list = normalizeMutations(entries || []);
  const total = mutationTotalMult(list);
  fish.mutations = list.map((v) => ({ name: v[0], mult: v[1] }));
  fish.mutation = list.length ? list[0][0] : 'なし';
  fish.mutation2 = list.length > 1 ? list[1][0] : null;
  fish.mutationMult = total;
  fish.variant = fish.mutation;
  fish.variant2 = fish.mutation2;
  fish.variantMult = total;
  return total;
}
// 変異抽選の候補。first が無ければ1つ目、あれば2つ目（同種・なし除く）。
// オート制限抽選では、1つ目・合計とも3倍を超える候補を出さない。
function mutationCandidates(autoFish, first) {
  if (!first) {
    return VARIANTS.filter((v) => !autoFish || v[1] <= AUTO_MUTATION_CAP);
  }
  return VARIANTS.filter((v) => v[0] !== 'なし' && v[0] !== first[0]
    && (!autoFish || first[1] * v[1] <= AUTO_MUTATION_CAP + 1e-9));
}
// 商品カタログ（竿・餌・船。サーバーが正本で、GET /api/world の
// catalog としてクライアントへ配る。販売島は島定義の shop が決める）
// 竿: luck=レア魚の出やすさ / lure=アタリ短縮 / control=リールバー幅 /
// resilience=進捗の減りにくさ / maxKg=耐荷重 / color・emissive=竿の見た目
const RODS = {
  wood:     { name: '木の竿',       price: 0,     level: 1,  luck: 0,   lure: 0,  control: 0,  resilience: 0,  maxKg: 10,   color: '#5b4632', emissive: '#000000', desc: '最初の一本。素朴で丈夫' },
  bamboo:   { name: '竹の竿',       price: 300,   level: 2,  luck: 10,  lure: 10, control: 5,  resilience: 6,  maxKg: 25,   color: '#7fae4c', emissive: '#000000', desc: 'しなやかで扱いやすい' },
  carbon:   { name: 'カーボン竿',   price: 800,   level: 4,  luck: 25,  lure: 20, control: 10, resilience: 12, maxKg: 60,   color: '#2b3440', emissive: '#000000', desc: '軽くて強い本格派' },
  yunagi:   { name: '夕凪の竿',     price: 1200,  level: 5,  luck: 35,  lure: 28, control: 14, resilience: 16, maxKg: 90,   color: '#e8875a', emissive: '#5e2a10', desc: '夕焼け色にほんのり光る。アタリが早い' },
  sky:      { name: '水色の竿',     price: 2000,  level: 7,  luck: 45,  lure: 35, control: 18, resilience: 22, maxKg: 150,  color: '#55d6f5', emissive: '#1a6b84', desc: '水色に光る、桟橋の憧れ' },
  coral:    { name: '珊瑚の竿',     price: 3500,  level: 8,  luck: 60,  lure: 40, control: 24, resilience: 28, maxKg: 250,  color: '#ff8fa3', emissive: '#7d2440', desc: '珊瑚色に光る南国の竿。粘り強い' },
  kuma:     { name: '伝説のクマ竿', price: 5000,  level: 10, luck: 80,  lure: 50, control: 28, resilience: 35, maxKg: 999,  color: '#ffc93c', emissive: '#8a5a00', desc: '金色に輝く伝説の一本' },
  stardust: { name: '星屑の竿',     price: 8000,  level: 11, luck: 95,  lure: 55, control: 34, resilience: 42, maxKg: 600,  color: '#9fe8ff', emissive: '#2a5a9a', desc: '星屑をまとって瞬く深海の竿' },
  volcano:  { name: '火山の竿',     price: 15000, level: 14, luck: 120, lure: 65, control: 40, resilience: 50, maxKg: 1500, color: '#e0503c', emissive: '#7d1a08', desc: '溶岩の熱を宿す竿' },
  ice:      { name: '氷の竿',       price: 22000, level: 16, luck: 140, lure: 70, control: 44, resilience: 56, maxKg: 2000, color: '#9fd8f2', emissive: '#2a6b9a', desc: '氷の結晶が瞬く雪原島の竿' },
  sakura:   { name: '桜の竿',       price: 34000, level: 20, luck: 165, lure: 78, control: 48, resilience: 64, maxKg: 3000, color: '#ff8fb8', emissive: '#9a2a5a', desc: '桜色に光るしなやかな竿' },
  ryu:      { name: '竜の竿',       price: 60000, level: 28, luck: 200, lure: 90, control: 55, resilience: 75, maxKg: 5000, color: '#2fbf8f', emissive: '#0a5e42', desc: '竜の力を宿す最強の竿' },
  shonyu:   { name: '鍾乳の竿',     price: 85000, level: 31, luck: 215, lure: 94, control: 58, resilience: 80, maxKg: 6000, color: '#63e6be', emissive: '#0a4a3a', desc: '鍾乳石の結晶が光る洞窟の竿' },
  momiji:   { name: '紅葉の竿',     price: 120000, level: 35, luck: 235, lure: 100, control: 62, resilience: 88, maxKg: 8000, color: '#d83a2f', emissive: '#5e1408', desc: '紅葉色に燃える秋の竿' },
  tenku:    { name: '天空の竿',     price: 180000, level: 42, luck: 260, lure: 108, control: 68, resilience: 100, maxKg: 12000, color: '#a8e6f5', emissive: '#2a6b9a', desc: '雲と空の力を宿す最終の竿' },
  // 管理者限定竿：どの島のショップ品揃えにも入れない（購入不可）。
  // 管理者で入室したクライアントへ自動で所有付与される
  admin:    { name: '👑 運営の竿',   price: 0,     level: 1,  luck: 275, lure: 112, control: 72, resilience: 105, maxKg: 9999, color: '#f7f3e8', emissive: '#6b5f3a', desc: '運営だけが持てる天使の白い竿。左右の羽がゆっくり羽ばたき、釣り上げると釣った場所に天の光と羽根が降る' },
};
// 餌カタログ（1個あたりの価格。購入は5個単位、キャストごとに1個消費）
// mutationMult は変異の出現重み倍率（エンチャントの変異倍率と掛け算）。
// 変異効果は割合で効くため、安い餌を格上の島へ持ち込むと上位餌より
// 得になってしまう。そこで変異効果は「島の必要レベルが
// mutationMaxLevel 以下」のときだけ有効にする（Luck・Lure・粘りは常時）。
// 価格・効果は、想定島＋その島の竿で「期待値の増分−餌代」が
// ほぼトントン〜ややプラスになるよう調整済み（旧価格では全餌マイナス）。
const BAITS = {
  worm:        { name: 'ミミズ',           icon: '🪱', price: 5,   level: 1,  luck: 10, lure: 0,  resilience: 0,  mutationMult: 1.2,  mutationMaxLevel: 5,  desc: 'Luck+10・変異の出やすさ×1.2（Lv5までの島）' },
  shrimp:      { name: 'エビ',             icon: '🦐', price: 5,   level: 1,  luck: 0,  lure: 15, resilience: 0,  mutationMult: 1.2,  mutationMaxLevel: 5,  desc: 'Lure+15・変異の出やすさ×1.2（Lv5までの島）' },
  ami:         { name: '夕凪アミ',         icon: '🦐', price: 10,  level: 3,  luck: 15, lure: 20, resilience: 0,  mutationMult: 1.25, mutationMaxLevel: 7,  desc: 'Luck+15・Lure+20・変異の出やすさ×1.25（Lv7までの島）' },
  squid:       { name: 'イカの切り身',     icon: '🦑', price: 25,  level: 1,  luck: 25, lure: 0,  resilience: 10, mutationMult: 1.3,  mutationMaxLevel: 8,  desc: 'Luck+25・粘り+10・変異の出やすさ×1.3（Lv8までの島）' },
  coralshrimp: { name: 'サンゴエビ',       icon: '🦐', price: 25,  level: 8,  luck: 20, lure: 30, resilience: 5,  mutationMult: 1.35, mutationMaxLevel: 12, desc: 'Luck+20・Lure+30・粘り+5・変異の出やすさ×1.35（Lv12までの島）' },
  plankton:    { name: '星屑プランクトン', icon: '✨', price: 25,  level: 6,  luck: 40, lure: 10, resilience: 10, mutationMult: 1.4,  mutationMaxLevel: 8,  desc: 'Luck+40・Lure+10・粘り+10・変異の出やすさ×1.4（Lv8までの島）' },
  lavaworm:    { name: '溶岩ミミズ',       icon: '🔥', price: 55,  level: 12, luck: 55, lure: 15, resilience: 20, mutationMult: 1.5,  mutationMaxLevel: 15, desc: 'Luck+55・Lure+15・粘り+20・変異の出やすさ×1.5（Lv15までの島）' },
  yukimushi:   { name: '雪虫',             icon: '❄️', price: 70,  level: 15, luck: 65, lure: 20, resilience: 20, mutationMult: 1.6,  mutationMaxLevel: 18, desc: 'Luck+65・Lure+20・粘り+20・変異の出やすさ×1.6（Lv18までの島）' },
  sakuraebi:   { name: '桜エビ',           icon: '🦐', price: 85,  level: 18, luck: 75, lure: 25, resilience: 25, mutationMult: 1.7,  mutationMaxLevel: 22, desc: 'Luck+75・Lure+25・粘り+25・変異の出やすさ×1.7（Lv22までの島）' },
  ryubait:     { name: '竜鱗フレーク',     icon: '🐉', price: 170, level: 26, luck: 95, lure: 30, resilience: 35, mutationMult: 1.85, mutationMaxLevel: 30, desc: 'Luck+95・Lure+30・粘り+35・変異の出やすさ×1.85（Lv30までの島）' },
  cavebait:    { name: '鍾乳ミミズ',       icon: '🪱', price: 210, level: 31, luck: 105, lure: 32, resilience: 38, mutationMult: 1.95, mutationMaxLevel: 36, desc: 'Luck+105・Lure+32・粘り+38・変異の出やすさ×1.95（Lv36までの島）' },
  aurorabait:  { name: '極光プランクトン', icon: '🌌', price: 260, level: 37, luck: 118, lure: 36, resilience: 42, mutationMult: 2.05, mutationMaxLevel: 41, desc: 'Luck+118・Lure+36・粘り+42・変異の出やすさ×2.05（Lv41までの島）' },
  tenkubait:   { name: '雲の綿菓子',       icon: '☁️', price: 320, level: 42, luck: 132, lure: 40, resilience: 48, mutationMult: 2.15, mutationMaxLevel: 44, desc: 'Luck+132・Lure+40・粘り+48・変異の出やすさ×2.15（Lv44までの島）' },
};
// 船カタログ: 安い船は遅く、高い船は速い（speed=units/sec）
// 島拡大・島間展開に合わせ速度は旧比1.8倍。よりみち島→夕凪島は325units:
// 木約32秒／モーター約17秒／ジェット約11秒（航海感を残すため完全相殺はしない）
const BOATS = {
  woodboat: { name: '木のボート',       icon: '🛶', price: 500,   level: 1,  speed: 10.1,  color: '#9a6b42', accent: '#f5f0e0', emissive: '#000000', desc: 'のんびり帆走。隣の島まで約32秒' },
  motor:    { name: 'モーターボート',   icon: '🚤', price: 2000,  level: 1,  speed: 18.9,    color: '#e0503c', accent: '#f5f7f8', emissive: '#000000', desc: 'エンジンでぐんぐん進む。隣の島まで約17秒' },
  coralcat: { name: '珊瑚カタマラン',   icon: '⛵', price: 4000,  level: 8,  speed: 24.3, color: '#ff8fa3', accent: '#ffffff', emissive: '#000000', desc: '双胴で安定した南国の船（珊瑚島限定）' },
  jet:      { name: '水色ジェット',     icon: '🛥', price: 6000,  level: 1,  speed: 29.7, color: '#55d6f5', accent: '#0b2b38', emissive: '#1a6b84', desc: '水色に光る高速艇。隣の島まで約11秒' },
  staryacht:{ name: '星屑ヨット',       icon: '⛵', price: 9000,  level: 6,  speed: 32.4,   color: '#3a3f7d', accent: '#9fe8ff', emissive: '#2a5a9a', desc: '星屑に光る夜のヨット（星屑島限定）' },
  lavajet:  { name: '溶岩ジェット',     icon: '🚀', price: 12000, level: 12, speed: 37.8,   color: '#b83a2f', accent: '#ffd166', emissive: '#7d1a08', desc: '溶岩色の高速艇（火山島限定）' },
  iceboat:  { name: '氷船',             icon: '🧊', price: 16000, level: 15, speed: 41.4,   color: '#9fd8f2', accent: '#ffffff', emissive: '#2a6b9a', desc: '氷を割って進む雪原島の船' },
  raiboat:  { name: '雷艇',             icon: '⚡', price: 24000, level: 22, speed: 46.8,   color: '#ffd166', accent: '#3a3f7d', emissive: '#8a6b00', desc: '雷のように速い艇（きのこ島・雷島限定）' },
  ryuboat:  { name: '竜船',             icon: '🐉', price: 40000, level: 30, speed: 54,   color: '#2f8a6b', accent: '#ffd166', emissive: '#0a5e42', desc: '竜の加護を受けた最速の船（竜島限定）' },
  caveboat: { name: '鍾乳ボート',       icon: '🦇', price: 55000, level: 31, speed: 57.6,   color: '#2a6b7d', accent: '#63e6be', emissive: '#0a2e3a', desc: '洞窟の結晶をまとう高速ボート（鍾乳島限定）' },
  tenkuboat:{ name: '天空艇',           icon: '☁️', price: 90000, level: 40, speed: 62.1, color: '#a8e6f5', accent: '#ffffff', emissive: '#2a6b9a', desc: '雲の上を滑るような最速の艇（遺跡島・天空島限定）' },
  adminboat:{ name: '🪽 運営の船',      icon: '🪽', price: 0,     level: 1,  speed: 64.8,   color: '#f7f3e8', accent: '#ffd166', emissive: '#6b5f3a', desc: '運営だけが乗れる天使の白い船。左右の大きな羽が羽ばたき、海をいちばん速く渡る' },
};
const CATALOGS = { rods: RODS, baits: BAITS, boats: BOATS };
// ルミ版の価格上書き（竿は必要レベル据え置き、餌は20個パック価格）。
// 船・管理者限定竿はカタログ自体から外す（購入も装備も不可）。
const BAIT_PACK_SIZE = LUMI_MODE ? 20 : 5;
if (LUMI_MODE) {
  const lumiRodPrice = { bamboo: 150, carbon: 500, yunagi: 900, sky: 1600, coral: 2800 };
  for (const [id, price] of Object.entries(lumiRodPrice)) RODS[id].price = price;
  const lumiBait = {
    worm: { price: 4 }, shrimp: { price: 4 }, ami: { price: 8 },
    squid: { price: 12 }, coralshrimp: { price: 16, level: 6 },
  };
  for (const [id, o] of Object.entries(lumiBait)) {
    BAITS[id].price = o.price;
    if (o.level !== undefined) BAITS[id].level = o.level;
    BAITS[id].mutationMaxLevel = 99; // 島は1つ・必要レベル1なので常に有効
    BAITS[id].desc = BAITS[id].desc.replace(/（Lv\d+までの島）/, '');
  }
}
// クライアントへ配るカタログ（id付き配列）
function catalogDef() {
  const list = (cat, ids) => Object.entries(cat)
    .filter(([id]) => !ids || ids.includes(id))
    .map(([id, v]) => ({ id, ...v }));
  if (LUMI_MODE) {
    return {
      rods: list(RODS, LUMI_ROD_IDS), baits: list(BAITS, LUMI_BAIT_IDS),
      boats: [],
    };
  }
  return { rods: list(RODS), baits: list(BAITS), boats: list(BOATS) };
}
// 島の品揃え（shop）の検証。未指定なら必要レベルに応じた既定の品揃え。
// 不明な商品IDはエラー（不正定義でクライアントを壊さない）。
function defaultShop(requiredLevel) {
  if (requiredLevel >= 42) return { rods: ['tenku'], baits: ['aurorabait', 'tenkubait'], boats: ['tenkuboat'] };
  if (requiredLevel >= 35) return { rods: ['shonyu', 'momiji'], baits: ['cavebait', 'aurorabait'], boats: ['caveboat', 'tenkuboat'] };
  if (requiredLevel >= 31) return { rods: ['ryu', 'shonyu'], baits: ['ryubait', 'cavebait'], boats: ['ryuboat', 'caveboat'] };
  if (requiredLevel >= 26) return { rods: ['sakura', 'ryu'], baits: ['sakuraebi', 'ryubait'], boats: ['raiboat', 'ryuboat'] };
  if (requiredLevel >= 18) return { rods: ['ice', 'sakura'], baits: ['yukimushi', 'sakuraebi'], boats: ['iceboat', 'raiboat'] };
  if (requiredLevel >= 15) return { rods: ['volcano', 'ice'], baits: ['lavaworm', 'yukimushi'], boats: ['lavajet', 'iceboat'] };
  if (requiredLevel >= 12) return { rods: ['kuma', 'volcano'], baits: ['squid', 'lavaworm'], boats: ['jet', 'lavajet'] };
  if (requiredLevel >= 8) return { rods: ['sky', 'coral', 'kuma'], baits: ['shrimp', 'squid', 'coralshrimp'], boats: ['motor', 'coralcat', 'jet'] };
  if (requiredLevel >= 6) return { rods: ['kuma', 'stardust'], baits: ['squid', 'plankton'], boats: ['motor', 'staryacht'] };
  if (requiredLevel >= 3) return { rods: ['carbon', 'yunagi', 'sky'], baits: ['worm', 'shrimp', 'ami'], boats: ['woodboat', 'motor'] };
  return { rods: ['wood', 'bamboo'], baits: ['worm', 'shrimp'], boats: ['woodboat'] };
}
function validateShop(raw, requiredLevel) {
  if (raw === undefined || raw === null) return { shop: defaultShop(requiredLevel) };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'shopの定義が不正です' };
  const shop = {};
  for (const key of ['rods', 'baits', 'boats']) {
    const list = raw[key] === undefined ? [] : raw[key];
    if (!Array.isArray(list) || list.length > 20) {
      return { error: `shop.${key} は商品IDの配列（20個まで）で指定してね` };
    }
    const ids = [];
    for (const id of list) {
      if (typeof id !== 'string' || !CATALOGS[key][id]) {
        return { error: `shop.${key} に不明な商品IDがあるよ: ${String(id).slice(0, 32)}` };
      }
      if (id === 'admin' || id === 'adminboat') {
        return { error: `shop.${key} に管理者限定アイテムは入れられないよ` };
      }
      if (!ids.includes(id)) ids.push(id);
    }
    shop[key] = ids;
  }
  return { shop };
}
// その商品を販売している島の一覧（「○○島で買えるよ」表示用）
function soldAtIslands(kind, itemId) {
  const key = kind === 'rod' ? 'rods' : kind === 'bait' ? 'baits' : 'boats';
  return ISLANDS.filter((isl) => isl.shop && isl.shop[key].includes(itemId));
}
// テスト用に船の速度上限を上げる倍率（通常1）
const BOAT_SPEED_MULT = Math.max(0.1, Number(process.env.FISHING_BOAT_SPEED_MULT || 1) || 1);
function validRodId(id) {
  if (LUMI_MODE) return LUMI_ROD_IDS.includes(id) ? id : 'wood';
  return Object.prototype.hasOwnProperty.call(RODS, id) ? id : 'wood';
}
function validBaitId(id) {
  if (LUMI_MODE) return LUMI_BAIT_IDS.includes(id) ? id : null;
  return Object.prototype.hasOwnProperty.call(BAITS, id) ? id : null;
}
function validBoatId(id) {
  if (LUMI_MODE) return null; // ルミ版は船なし（申告があっても無効）
  return Object.prototype.hasOwnProperty.call(BOATS, id) ? id : null;
}
// 運営限定船は管理者だけ使える（クライアント申告のboatIdを鵜呑みにしない）
function usableBoatId(discordId, id) {
  const boatId = validBoatId(id);
  if (boatId === 'adminboat' && discordId !== ADMIN_DISCORD_ID) return null;
  return boatId;
}
function validLevel(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(1, Math.min(99, n)) : 1;
}
const COLORS = [
  '#55D6F5', '#FF8FA3', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D',
  '#63E6BE', '#F783AC', '#74C0FC', '#E599F7', '#A9E34B', '#FFC078',
];
const STAMPS = ['👍', '🎣', '🎉', '😆', '👏', '🐟', '✨', '💦'];

function drawFish(luck = 0, islandId = 'home', waterKind = 'sea', opts = {}) {
  const isl = islandById(islandId) || islandById('home');
  let pool = (waterKind === 'pond' && isl && isl.pondFish && isl.pondFish.length)
    ? isl.pondFish
    : ((isl && isl.fish && isl.fish.length) ? isl.fish : BUILTIN_ISLANDS[0].fish);
  // オート釣り（運営付与制）: レア以上はほぼ出ない。99%はコモン/
  // アンコモンのみから抽選し、残り1%だけ通常抽選。高レアしかいない
  // 島（上位島）では最も安い魚だけに絞る（放置で高額魚を稼げない）。
  if (Number.isFinite(opts.maxTier)) {
    const capped = pool.filter((f) => (RARITY_TIER[f.rarity] ?? 0) <= opts.maxTier);
    // 竜島のようにレア以下の魚がいない島では、よりみち島の小魚プールへ
    // フォールバックする（巨大魚イベントの小魚がエピック以上にならない）
    pool = capped.length ? capped
      : BUILTIN_ISLANDS[0].fish
        .filter((f) => (RARITY_TIER[f.rarity] ?? 0) <= opts.maxTier);
  }
  const autoFish = opts.auto === true && Math.random() >= 0.01;
  if (autoFish) {
    const low = pool.filter((f) => (RARITY_TIER[f.rarity] ?? 0) <= 1);
    if (low.length) pool = low;
    else {
      const cheapest = Math.min(...pool.map((f) => f.value));
      pool = pool.filter((f) => f.value === cheapest);
    }
  }
  // Luckはレアリティ別に効く（高レアほど倍率が大きい）。
  // 例: Luck220でレア3.2倍・エピック約5倍・レジェンダリー約7.6倍・
  // ミシック約10.9倍・シークレット約16.4倍。コモンは不変。
  const LUCK_TIER_K = [0, 0.3, 1, 1.8, 3, 4.5, 7];
  const luckBase = Math.max(0, luck) / 100;
  const weights = pool.map((f) => f.weight
    * (1 + luckBase * (LUCK_TIER_K[RARITY_TIER[f.rarity] ?? 0] || 0)));
  const totalW = weights.reduce((sum, w) => sum + w, 0);
  let r = Math.random() * totalW;
  let def = pool[0];
  for (let i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) { def = pool[i]; break; } }
   const lo = def.minCm, hi = def.maxCm;
// sizeBias（エンチャント「魚群探知」）で大きいサイズ寄りになる
const sizeBias = Math.max(0, Math.min(3, Number(opts.sizeBias) || 0));
const sizeRoll = Math.pow(Math.random(), 1 / (1 + sizeBias));
const size = Math.min(hi, lo + Math.floor(sizeRoll * (hi - lo + 1)));
  // mutationMult（エンチャント「変異の雫」系・餌）で変異の重みが増える。
  // 2つ目の抽選でも同じ重み倍率が効く（同種は除いて再正規化）。
  const mutMult = autoFish ? 1
    : Math.max(1, Math.min(12, Number(opts.mutationMult) || 1));
  // オート制限抽選では合計倍率が3倍を超える組み合わせを出さない
  // （1つ目は発光3倍まで。2つ目は合計3倍以内に収まるものだけ）。
  const drawVariant = (candidates) => {
    const weights = candidates.map(
      (v) => v[2] * (v[0] === 'なし' ? 1 : mutMult));
    const total = weights.reduce((sum, w) => sum + w, 0);
    if (!(total > 0)) return null;
    let rv = Math.random() * total;
    for (let i = 0; i < candidates.length; i++) {
      rv -= weights[i];
      if (rv <= 0) return candidates[i];
    }
    return candidates[candidates.length - 1];
  };
  const first = drawVariant(mutationCandidates(autoFish, null)) || VARIANTS[0];
  const mutations = first[0] === 'なし' ? [] : [first];
  if (mutations.length && Math.random() < MUTATION_SECOND_RATE) {
    const second = drawVariant(mutationCandidates(autoFish, first));
    if (second) mutations.push(second);
  }
  return makeFish(def, mutations, size);
}
// ルミ版の売却額：基本価格×サイズ係数（0.85〜1.15）×変異緩和係数
// （変異倍率の超過分の30%だけ効く。黄金5倍→2.2倍、宇宙15倍→5.2倍、
// 二重上限30倍→9.7倍）。整数ルミで最低1ルミ。
function lumiFishPrice(value, sizeRatio, totalMult) {
  const sizeFactor = 0.85 + 0.3 * sizeRatio;
  const mutFactor = 1 + (Math.min(totalMult, MUTATION_TOTAL_CAP) - 1) * 0.3;
  return Math.max(1, Math.round(value * sizeFactor * mutFactor));
}
// ルミ版の1匹あたり期待売却額（サイズ一様・変異分布・二重変異・
// 餌の変異倍率込みの厳密計算。図鑑報酬と経済検証に使う）
function lumiFishPriceEV(def, mutationMult = 1) {
  const mutMult = Math.max(1, Math.min(12, Number(mutationMult) || 1));
  const firstWeights = VARIANTS.map(
    (v) => v[2] * (v[0] === 'なし' ? 1 : mutMult));
  const firstTotal = firstWeights.reduce((a, w) => a + w, 0);
  const sizeSteps = 20;
  const priceAt = (totalMult) => {
    let sum = 0;
    for (let i = 0; i < sizeSteps; i++) {
      sum += lumiFishPrice(def.value, (i + 0.5) / sizeSteps, totalMult);
    }
    return sum / sizeSteps;
  };
  let ev = 0;
  VARIANTS.forEach((v, i) => {
    const pFirst = firstWeights[i] / firstTotal;
    if (v[0] === 'なし') { ev += pFirst * priceAt(1); return; }
    ev += pFirst * (1 - MUTATION_SECOND_RATE) * priceAt(v[1]);
    const seconds = VARIANTS.filter(
      (v2) => v2[0] !== 'なし' && v2[0] !== v[0]);
    const secondTotal = seconds.reduce((a, v2) => a + v2[2] * mutMult, 0);
    for (const v2 of seconds) {
      const pSecond = (v2[2] * mutMult) / secondTotal;
      ev += pFirst * MUTATION_SECOND_RATE * pSecond
        * priceAt(Math.min(MUTATION_TOTAL_CAP, v[1] * v2[1]));
    }
  });
  return ev;
}
// 定義・変異・サイズから釣果オブジェクトを作る（通常抽選と管理者パネルの
// 魚付与／次回釣果固定で共通。価格・重さ・XPの計算式はここが正本）。
// variant は VARIANTS要素1つでも、変異名／要素の配列（最大2つ）でもよい。
function makeFish(def, variant, size) {
  const lo = def.minCm, hi = def.maxCm;
  size = Math.max(lo, Math.min(hi, Math.floor(Number(size)) || hi));
  const sizeFactor = 0.7 + ((size - lo) / Math.max(1, hi - lo)) * 0.9;
  // 単体のVARIANTS要素・変異名・それらの配列のどれでも正規化できる
  const entries = normalizeMutations(variant);
  const totalMult = mutationTotalMult(entries);
  const price = LUMI_MODE
    ? lumiFishPrice(def.value, (size - lo) / Math.max(1, hi - lo), totalMult)
    : Math.max(1, Math.round(def.value * sizeFactor * totalMult));
  const weightKg = Math.max(0.01, Math.round(def.weightCoef * (size / 100) ** 3 * 1000) / 1000);
  const xp = LUMI_MODE ? Math.round(6 + price * 0.8) : Math.round(8 + price / 10);
  const fish = {
    name: def.name, value: def.value, size,
    sizeFactor: Math.round(sizeFactor * 100) / 100,
    rarity: def.rarity, weightKg, xp,
    color: def.color, model: def.model,
    price,
  };
  applyMutationsToFish(fish, entries);
  return fish;
}

// 魚の強さ（リール戦の難しさと最低所要時間）。価格とサイズで決まる。
function fishPower(fish) {
  const p = Math.min(3, fish.price / (LUMI_MODE ? 30 : 250)) + Math.min(1, fish.size / 120);
  return Math.round(p * 100) / 100; // 0〜4程度
}
function minReelMs(fish) {
  return Math.round(1500 + fishPower(fish) * 1200);
}
// レベル不足時の進捗の増え方（/秒）。レベル差（必要レベル−
// プレイヤーレベル）が小さいほど進みやすく、大きいほど進みにくい。
// 差1=+20、差2=+16、差3=+12、差4=+8、差5以上=+5（下限）。
// 通常時+24/秒を超えない。クライアントも同じ式を使う
// （サーバーがキャスト時に差を保持し、フッキング応答で渡す）。
function underLevelGain(levelDiff) {
  const diff = Math.max(0, Math.floor(Number(levelDiff) || 0));
  if (diff <= 0) return 24;
  return Math.max(5, 24 - diff * 4);
}
// 実際に適用する最低リール時間。クライアントの進捗は開始値
// （35＋開始進捗エンチャント、上限95）から重なり続けて
// +24/秒（gainMult倍・耐荷重オーバーで0.8倍、レベル不足時は
// underLevelGain(差)/秒）で満タンになる。これより長い最低時間を課すと、
// 進捗が満タン近く（97で頭打ち）に張り付いたまま釣れない
// 状態になるため、最低時間は「満タンまでの最短時間」を上限とする。
// 高額魚ほど最低時間が長くなる性質は、その範囲で維持される。
function effectiveMinReelMs(p) {
  const ench = (p && p.castEnchant) || {};
  const rod = (p && p.castRod) || RODS.wood;
  const startProgress = Math.min(95, 35 + (ench.startProgress || 0));
  const heavy = p && p.fish && p.fish.weightKg > rod.maxKg * (1 + (ench.maxKgPct || 0))
    && !ench.heavyIgnore;
  const gain = ((p && p.castUnderLevel)
    ? underLevelGain(p.castLevelDiff) * (ench.gainMult || 1)
    : 24 * (ench.gainMult || 1) * (heavy ? 0.8 : 1))
    * (p && p.castGiantFish ? GIANT_GAIN_MULT : 1);
  const fillMs = ((100 - startProgress) / gain) * 1000;
  if (p && p.castUnderLevel) return Math.round(fillMs);
  return Math.round(Math.min(minReelMs(p.fish), fillMs));
}
// レアリティの段階（リール難易度用。魚名は伏せてティア数値だけクライアントへ渡す）
const RARITY_TIER = {
  'コモン': 0, 'アンコモン': 1, 'レア': 2, 'エピック': 3,
  'レジェンダリー': 4, 'ミシック': 5, 'シークレット': 6,
};
const MAX_REEL_MS = 60000;
// エンチャント石：釣り上げるたびに0.8%で入手（海・池・全島共通。
// 旧0.5%から引き上げ）。「石拾い」系エンチャントの stoneMult が
// この確率に掛かる（石拾いIで1.6%、石探しIで2.8%、石の磁石Iで4.8%）。
// 魚とは別枠のアイテムで、売却はできない（エンチャント専用）。
// ルミ版は祭壇（水中エンチャント）無効のため石もドロップしない
const STONE_RATE = LUMI_MODE ? 0 : Math.max(0, Math.min(1,
  Number(process.env.FISHING_STONE_RATE ?? 0.008) || 0));
// ---- 巨大魚イベント ----
// 海のどこか（島から離れた沖）に巨大魚が現れ、10分間だけ船上から
// 釣れる。キャストのたびに低い確率で巨大魚がかかり、ほとんどは
// 小魚（レア以下）が釣れる。誰か1人が釣り上げたら終了。
// 発生は管理者パネル＋自動開催（プレイヤーがいる時間だけ進む
// 2〜4時間間隔）。判定・抽選・終了はすべてサーバー側。
const GIANT_FISH_DEF = {
  name: '大海原のヌシ', value: 40000, weight: 1, minCm: 600, maxCm: 900,
  rarity: 'シークレット', weightCoef: 0.8, color: '#1d4e6b', model: 'fish',
};
const GIANT_RADIUS = 20; // この半径内では船上でもキャストできる
const GIANT_CHANCE = Math.max(0, Math.min(1,
  Number(process.env.FISHING_GIANT_CHANCE ?? 0.04) || 0));
const GIANT_DURATION_MS = Math.max(1000,
  Number(process.env.FISHING_GIANT_DURATION_MS) || 10 * 60 * 1000);
const GIANT_AUTO_MIN_MS = Math.max(250,
  Number(process.env.FISHING_GIANT_AUTO_MIN_MS) || 2 * 60 * 60 * 1000);
const GIANT_AUTO_MAX_MS = Math.max(GIANT_AUTO_MIN_MS,
  Number(process.env.FISHING_GIANT_AUTO_MAX_MS) || 4 * 60 * 60 * 1000);
const GIANT_GAIN_MULT = 0.55; // 巨大魚のリール進捗の増え方（長く粘る）
const GIANT_XP = 1500;
// エンチャント（水中ゾーンの祭壇で、石1個消費）
// 毎回リセット方式：再エンチャントすると前のものは消えて新しい種類に
// 置き換わる（重ねがけなし）。竿ごとに個別に保持する（セーブ保存）。
// 種類は45種（性能系・特殊効果系）、レアリティと段階（I/II/III）がある。
const ENCHANT_RARITY_WEIGHT = {
'コモン': 10, 'レア': 5, 'エピック': 2, 'レジェンダリー': 0.7, 'ミシック': 0.25,
 };
const ENCHANT_RARITY_RANK = {
'コモン': 1, 'レア': 2, 'エピック': 3, 'レジェンダリー': 4, 'ミシック': 5,
 };
const ENCHANTS = [{"id": "luck1", "name": "幸運の糸", "rarity": "コモン", "effects": {"luck": 12}}, {"id": "luck2", "name": "大漁の糸", "rarity": "レア", "effects": {"luck": 22}}, {"id": "luck3", "name": "星屑の祝福", "rarity": "エピック", "effects": {"luck": 38}}, {"id": "lure1", "name": "早合わせ", "rarity": "コモン", "effects": {"lure": 14}}, {"id": "lure2", "name": "疾風の誘い", "rarity": "レア", "effects": {"lure": 26}}, {"id": "lure3", "name": "深海の呼び声", "rarity": "エピック", "effects": {"lure": 42}}, {"id": "control1", "name": "安定のグリップ", "rarity": "コモン", "effects": {"control": 8}}, {"id": "control2", "name": "職人の手", "rarity": "レア", "effects": {"control": 15}}, {"id": "control3", "name": "龍の指先", "rarity": "エピック", "effects": {"control": 24}}, {"id": "resil1", "name": "粘りの糸", "rarity": "コモン", "effects": {"resilience": 10}}, {"id": "resil2", "name": "不屈の糸", "rarity": "レア", "effects": {"resilience": 20}}, {"id": "resil3", "name": "岩盤の粘り", "rarity": "エピック", "effects": {"resilience": 34}}, {"id": "maxkg1", "name": "大物吊り", "rarity": "コモン", "effects": {"maxKgPct": 0.6}}, {"id": "maxkg2", "name": "巨魚吊り", "rarity": "レア", "effects": {"maxKgPct": 1.5}}, {"id": "maxkg3", "name": "竜吊り", "rarity": "レジェンダリー", "effects": {"maxKgPct": 3.5}}, {"id": "mut1", "name": "変異の雫", "rarity": "コモン", "effects": {"mutationMult": 1.6}}, {"id": "mut2", "name": "虹色の雫", "rarity": "レア", "effects": {"mutationMult": 2.6}}, {"id": "mut3", "name": "幻色の雫", "rarity": "エピック", "effects": {"mutationMult": 4.5}}, {"id": "xp1", "name": "学びの糸", "rarity": "コモン", "effects": {"xpMult": 1.3}}, {"id": "xp2", "name": "賢者の糸", "rarity": "レア", "effects": {"xpMult": 1.7}}, {"id": "xp3", "name": "悟りの糸", "rarity": "エピック", "effects": {"xpMult": 2.4}}, {"id": "stone1", "name": "石拾い", "rarity": "コモン", "effects": {"stoneMult": 2}}, {"id": "stone2", "name": "石探し", "rarity": "レア", "effects": {"stoneMult": 3.5}}, {"id": "stone3", "name": "石の磁石", "rarity": "エピック", "effects": {"stoneMult": 6}}, {"id": "price1", "name": "商人の糸", "rarity": "コモン", "effects": {"priceMult": 1.15}}, {"id": "price2", "name": "黄金の糸", "rarity": "レア", "effects": {"priceMult": 1.35}}, {"id": "price3", "name": "宝船の糸", "rarity": "エピック", "effects": {"priceMult": 1.7}}, {"id": "start1", "name": "先手必勝", "rarity": "レア", "effects": {"startProgress": 12}}, {"id": "gain1", "name": "巻き上げ上手", "rarity": "レア", "effects": {"gainMult": 1.25}}, {"id": "size1", "name": "魚群探知", "rarity": "レア", "effects": {"sizeBias": 0.8}}, {"id": "fishslow1", "name": "魚の眠気", "rarity": "コモン", "effects": {"fishSpeedMult": 0.85}}, {"id": "fishslow2", "name": "深海の子守唄", "rarity": "レア", "effects": {"fishSpeedMult": 0.7}}, {"id": "decay1", "name": "減衰耐性", "rarity": "コモン", "effects": {"decayMult": 0.8}}, {"id": "decay2", "name": "不滅の進捗", "rarity": "レア", "effects": {"decayMult": 0.62}}, {"id": "fatigue1", "name": "疲労促進", "rarity": "コモン", "effects": {"fatigueSec": 6}}, {"id": "fatigue2", "name": "疲れさせる糸", "rarity": "レア", "effects": {"fatigueSec": 12}}, {"id": "hook1", "name": "反応速度", "rarity": "コモン", "effects": {"hookWindowMs": 400}}, {"id": "hook2", "name": "神経研ぎ", "rarity": "レア", "effects": {"hookWindowMs": 900}}, {"id": "shake1", "name": "シェイク名人", "rarity": "コモン", "effects": {"shakeMult": 1.8}}, {"id": "shake2", "name": "渦巻きシェイク", "rarity": "レア", "effects": {"shakeMult": 3}}, {"id": "bait1", "name": "餌節約", "rarity": "コモン", "effects": {"baitSave": 0.3}}, {"id": "bait2", "name": "餌の錬金", "rarity": "レア", "effects": {"baitSave": 0.6}}, {"id": "heavy1", "name": "重量無効", "rarity": "エピック", "effects": {"heavyIgnore": 1}}, {"id": "twin1", "name": "双子の糸", "rarity": "レジェンダリー", "effects": {"luck": 15, "mutationMult": 1.8}}, {"id": "dragon1", "name": "竜神の祝福", "rarity": "ミシック", "effects": {"luck": 30, "lure": 25, "control": 15, "resilience": 20, "priceMult": 1.3, "xpMult": 1.5, "stoneMult": 3}}];
const enchantById = (id) => ENCHANTS.find((e) => e.id === id) || null;
// 段階（1〜3）で効果を拡大する。倍率系は「1からの差分」を拡大する
function enchantEffects(def, tier) {
const tm = [0, 1, 1.7, 2.5][Math.max(1, Math.min(3, Math.floor(tier) || 1))];
const out = { };
for (const [k, v] of Object.entries(def.effects)) {
out[k] = k.endsWith('Mult')? 1 + (v - 1) * tm: v * tm;
}
if (out.startProgress) out.startProgress = Math.min(45, out.startProgress);
if (out.baitSave) out.baitSave = Math.min(0.85, out.baitSave);
if (out.fishSpeedMult) out.fishSpeedMult = Math.max(0.45, out.fishSpeedMult);
if (out.decayMult) out.decayMult = Math.max(0.35, out.decayMult);
if (out.hookWindowMs) out.hookWindowMs = Math.min(2500, out.hookWindowMs);
return out;
}
function rollEnchant() {
const total = ENCHANTS.reduce(
(sum, e) => sum + (ENCHANT_RARITY_WEIGHT[e.rarity] || 1), 0);
let r = Math.random() * total;
let def = ENCHANTS[0];
for (const e of ENCHANTS) {
r -= ENCHANT_RARITY_WEIGHT[e.rarity] || 1;
if (r <= 0) { def = e; break;}
}
const tr = Math.random();
const tier = tr < 0.55? 1: tr < 0.85? 2: 3;
return { def, tier };
}
// クライアント申告のエンチャント参照をカタログで検証する（不正なら無効）
function sanitizeEnchantRef(raw) {
if (!raw || typeof raw!== 'object' || Array.isArray(raw)) return null;
const def = enchantById(raw.id);
if (!def) return null;
const tier = Math.max(1, Math.min(3, Math.floor(Number(raw.tier)) || 1));
return {
id: def.id, tier, def,
effects: enchantEffects(def, tier),
glow: Math.min(10, (ENCHANT_RARITY_RANK[def.rarity] || 1) + tier - 1),
 };
}
const validEnchantLevel = (v) => {
if (LUMI_MODE) return 0; // ルミ版はエンチャントなし
const n = Math.floor(Number(v));
return Number.isFinite(n)? Math.max(0, Math.min(10, n)): 0;
 };

const players = new Map(); // id -> player
// 別端末入室で切断した旧プレイヤーの記録（id -> {token, message, expiresAt}）。
// kickedイベントがクライアントに届く前にSSE切断のonerrorが走ると、
// heartbeat 401→自動再入室→相手を切断、の奪い合いループになるため、
// 切断済みIDへのactionには通常401ではなく切断理由つき409を返して止める。
const kickedPlayers = new Map();
const KICKED_TTL_MS = 5 * 60 * 1000;
const KICKED_SSE_GRACE_MS = 500; // kicked送信後SSEを閉じるまでの猶予
// 無応答プレイヤーの掃除（「いない人が見える」対策）。
// クライアントは5秒ごとにheartbeatを送る。タブを閉じた・通信が切れた
// プレイヤーはheartbeatが止まるので、SSEが切れていれば約10秒、
// SSEが半開き（切断が検知できない）のままでも約30秒で全員の画面から消える。
// 旧仕様はSSE接続中だと90秒残り、SSE切断時も切断時刻から20秒残っていた。
const PLAYER_IDLE_NO_SSE_MS = Math.max(500,
  Number(process.env.FISHING_IDLE_NO_SSE_MS) || 10000);
const PLAYER_IDLE_SSE_MS = Math.max(PLAYER_IDLE_NO_SSE_MS,
  Number(process.env.FISHING_IDLE_SSE_MS) || 30000);
const PLAYER_SWEEP_MS = Math.min(5000, Math.max(250,
  Number(process.env.FISHING_SWEEP_MS) || 2000));
// SSEの生存確認。コメント行（: ping）はEventSourceで検知できないため、
// 名前付きpingイベントにして、クライアントが無音状態（半開き接続）を
// 検知して再接続＋snapshot照合できるようにする。
const SSE_PING_MS = Math.min(30000, Math.max(250,
  Number(process.env.FISHING_SSE_PING_MS) || 10000));
const feed = []; // 釣果フィード（直近20）
const chatLog = []; // 直近30

function sanitizeText(s, maxLen) {
  if (typeof s !== 'string') return '';
  return s.replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function publicPlayer(p) {
  const hit = islandAt(p.x, p.z);
  return {
    id: p.id, name: p.name, color: p.color,
    x: p.x, z: p.z,
    // yは地形高さ＋Fly中の浮上高さ（管理者のみ。姿が見えたまま飛ぶ）
    y: Math.round((terrainHeightAt(p.x, p.z) + (p.flying ? (p.flyY || 0) : 0)) * 100) / 100,
    flying: !!p.flying, flyY: p.flying ? Math.round((p.flyY || 0) * 100) / 100 : 0,
    rotY: p.rotY, moving: !!p.moving, running: !!p.running,
    state: p.state, bobber: p.bobber || null,
    rodId: p.rodId || 'wood', level: p.level || 1,
    enchantLevel: p.enchantLevel || 0,
    holding: !p.holding ? null : p.holding.kind === 'stone' ? {
      kind: 'stone', name: 'エンチャント石', rarity: 'エピック',
      mutation: 'なし', mutation2: null, mutations: [],
      size: 0, color: '#8a4dff', model: 'stone',
    } : {
      kind: 'fish',
      name: p.holding.fish.name, rarity: p.holding.fish.rarity,
      mutation: p.holding.fish.mutation || p.holding.fish.variant,
      mutation2: p.holding.fish.mutation2 || p.holding.fish.variant2 || null,
      mutations: fishMutationEntries(p.holding.fish)
        .map((v) => ({ name: v[0], mult: v[1] })),
      size: p.holding.fish.size, color: p.holding.fish.color,
      model: p.holding.fish.model,
    },
    boatId: p.boatId || null,
    island: hit ? hit.island.id : null,
    // 操縦中の船（運転手のみ）。同乗者は riding に運転手IDが入る
    boat: p.boat ? {
      boatId: p.boat.boatId, x: p.boat.x, z: p.boat.z, rotY: p.boat.rotY,
      passengers: p.boat.passengers.slice(),
    } : null,
    riding: p.riding || null,
  };
}

// スペクテーター中の管理者は人数に含めない
function visibleCount() {
  let n = 0;
  for (const p of players.values()) if (!p.spectator) n++;
  return n;
}
// SSEへ書き込む。死んだ接続（終了済み・書き込みエラー）は即座に外し、
// 掃除側が「SSEなし」の短いタイムアウトで判定できるようにする。
function writeSse(p, payload) {
  if (!p.sse) return;
  if (p.sse.destroyed || p.sse.writableEnded) { p.sse = null; return; }
  try { p.sse.write(payload); } catch (_) { p.sse = null; }
}
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  // スペクテーター本人のイベント（state/move等）は他者へ流さない。
  // チャットだけは仕様通り全員に見える。
  const actorId = data && (data.id || (data.player && data.player.id));
  const actor = actorId ? players.get(actorId) : null;
  for (const p of players.values()) {
    if (actor && actor.spectator && event !== 'chat' && p.id !== actor.id) continue;
    writeSse(p, payload);
  }
}
// 本人以外へ配信（スペクテーター開始時の「消えた」通知など）
function broadcastOthers(except, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const p of players.values()) {
    if (p.id === except.id) continue;
    writeSse(p, payload);
  }
}
function sendTo(p, event, data) {
  writeSse(p, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ---- 巨大魚イベント本体 ----
let giantEvent = null; // {id,x,z,startedAt,endsAt,auto}
let giantTimer = null;
let giantSeq = 0;
const giantAutoDelay = () => GIANT_AUTO_MIN_MS
  + Math.random() * (GIANT_AUTO_MAX_MS - GIANT_AUTO_MIN_MS);
let giantNextAutoAt = Date.now() + giantAutoDelay();
function publicGiantEvent() {
  if (LUMI_MODE || !giantEvent) return null;
  const near = nearestDockIsland(giantEvent.x, giantEvent.z);
  return {
    id: giantEvent.id, x: giantEvent.x, z: giantEvent.z,
    radius: GIANT_RADIUS, startedAt: giantEvent.startedAt,
    endsAt: giantEvent.endsAt, auto: !!giantEvent.auto,
    nearestIsland: near ? near.island.name : null,
  };
}
function giantSpotOk(x, z) {
  if (!isSea(x, z)) return false;
  // 島の近くはなし（島の陸地矩形から60以上離れる。島拡大に合わせて
  // 中心距離ではなく海岸からの距離で判定する）。
  // ポータル島は通常海域の外なので対象外。深海の渦・海の固定障害物
  // からも離す（隠しの渦の場所はアナウンス等には出さない）。
  for (const r of LAND_RECTS) {
    const isl = islandById(r.island);
    if (!isl || isl.portal) continue;
    if (rectDist(x, z, r) < 60) return false;
  }
  if (Math.hypot(x - ABYSS_VORTEX.x, z - ABYSS_VORTEX.z) < 120) return false;
  if (Math.hypot(x - WHIRLPOOL.x, z - WHIRLPOOL.z) < 160) return false;
  if (SEA_OBSTACLES.some((o) => Math.hypot(x - o.x, z - o.z) < 45)) return false;
  return true;
}
function pickGiantSpot() {
  for (let i = 0; i < 300; i++) {
    const x = SEA_BOUNDS.minX + 40
      + Math.random() * (SEA_BOUNDS.maxX - SEA_BOUNDS.minX - 80);
    const z = SEA_BOUNDS.minZ + 40
      + Math.random() * (SEA_BOUNDS.maxZ - SEA_BOUNDS.minZ - 80);
    if (giantSpotOk(x, z)) {
      return { x: Math.round(x), z: Math.round(z) };
    }
  }
  for (let x = SEA_BOUNDS.minX + 40; x <= SEA_BOUNDS.maxX - 40; x += 20) {
    for (let z = SEA_BOUNDS.minZ + 40; z <= SEA_BOUNDS.maxZ - 40; z += 20) {
      if (giantSpotOk(x, z)) return { x, z };
    }
  }
  return null;
}
function giantDirectionText(x, z) {
  const near = nearestDockIsland(x, z);
  if (!near) return '沖合';
  const dx = x - near.island.ox, dz = z - near.island.oz;
  const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
  const idx = ((Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) % 8) + 8) % 8;
  return `${near.island.name}の${dirs[idx]}の沖`;
}
function startGiantEvent(auto) {
  if (LUMI_MODE) return null; // ルミ版は巨大魚イベントなし
  if (giantEvent) return null;
  const spot = pickGiantSpot();
  if (!spot) return null;
  const now = Date.now();
  giantEvent = {
    id: ++giantSeq, x: spot.x, z: spot.z,
    startedAt: now, endsAt: now + GIANT_DURATION_MS, auto: !!auto,
  };
  if (giantTimer) clearTimeout(giantTimer);
  giantTimer = setTimeout(expireGiantEvent, GIANT_DURATION_MS);
  if (giantTimer.unref) giantTimer.unref();
  const where = giantDirectionText(spot.x, spot.z);
  broadcast('giant_event', {
    event: publicGiantEvent(),
    message: `🐋 巨大魚が${where}に現れた！船で近づいて釣ろう（10分間・1人だけ釣れる）`,
  });
  return giantEvent;
}
function endGiantEvent(reason, catcherName) {
  if (!giantEvent) return false;
  const ev = giantEvent;
  giantEvent = null;
  if (giantTimer) { clearTimeout(giantTimer); giantTimer = null; }
  giantNextAutoAt = Date.now() + giantAutoDelay();
  const message = reason === 'caught'
    ? `🎉 ${catcherName} が巨大魚「${GIANT_FISH_DEF.name}」を釣り上げた！イベント終了`
    : reason === 'admin'
      ? '🐋 巨大魚イベントは終了したよ'
      : '🐋 巨大魚は海の彼方へ消えてしまった…（時間切れ）';
  broadcast('giant_event_end', {
    eventId: ev.id, reason, catcherName: catcherName || null, message,
  });
  return true;
}
function expireGiantEvent() {
  if (!giantEvent) return;
  // 巨大魚がかかっている人がいる間は決着まで少し待つ（最大でも
  // リール制限時間で逃げるので無限には延びない）。新規の巨大魚
  // 抽選は endsAt を過ぎたら行わない。
  const hooked = [...players.values()].some((q) => q.castGiantFish
    && q.castGiantEventId === giantEvent.id
    && ['waiting', 'bite', 'reeling'].includes(q.state));
  if (hooked) {
    giantTimer = setTimeout(expireGiantEvent, 3000);
    if (giantTimer.unref) giantTimer.unref();
    return;
  }
  endGiantEvent('timeout');
}
// 自動開催の見回り。プレイヤーがいない間は次回時刻を後ろへずらし、
// 「プレイ中だけ2〜4時間に1回」になるようにする。
const GIANT_AUTO_CHECK_MS = Math.min(30000,
  Math.max(250, Math.floor(GIANT_AUTO_MIN_MS / 2)));
setInterval(() => {
  if (giantEvent) return;
  if (visibleCount() <= 0) {
    giantNextAutoAt += GIANT_AUTO_CHECK_MS;
    return;
  }
  if (Date.now() >= giantNextAutoAt) startGiantEvent(true);
}, GIANT_AUTO_CHECK_MS).unref();
function makeGiantFish() {
  const size = GIANT_FISH_DEF.minCm + Math.floor(
    Math.random() * (GIANT_FISH_DEF.maxCm - GIANT_FISH_DEF.minCm + 1));
  const fish = makeFish(GIANT_FISH_DEF, [], size); // 変異は付かない
  fish.giant = true;
  fish.xp = GIANT_XP;
  return fish;
}

function clearTimers(p) {
  if (p.biteTimer) clearTimeout(p.biteTimer);
  if (p.escapeTimer) clearTimeout(p.escapeTimer);
  if (p.reelTimer) clearTimeout(p.reelTimer);
  p.biteTimer = p.escapeTimer = p.reelTimer = null;
}

// ---- 船（自分で操縦＋同乗） ----
// 運転手は p.boat {boatId,x,z,rotY,passengers:[playerId]} を持ち、
// p.x/z は船の位置と一致させる。同乗者は p.riding=運転手ID で、
// p.x/z は座席位置に追従する。船の位置・速度上限・海上判定・
// 乗船/下船の距離はすべてサーバーで検証する。
function syncPassengers(driver) {
  if (!driver.boat) return;
  driver.boat.passengers.forEach((pid, i) => {
    const q = players.get(pid);
    if (!q) return;
    const seat = seatPosition(driver.boat, i);
    q.x = Math.round(seat.x * 100) / 100;
    q.z = Math.round(seat.z * 100) / 100;
    q.rotY = driver.boat.rotY;
    q.moving = driver.moving;
    q.running = false;
  });
}
// 下船させる（船に一番近い陸地へ）。運転手が降りたら同乗者も全員降りる。
// opts.lockedPassengerIds の同乗者は未解放島へ上陸できないため、
// 最寄りの解放済み島の船着き場へ戻す（理由 locked で通知）。
function disembark(p, island, bx, bz, opts = {}) {
  const spot = (Number.isFinite(bx) && Number.isFinite(bz))
    ? landingPoint(island, bx, bz) : disembarkPoint(island);
  if (p.boat) {
    const passengerIds = p.boat.passengers.slice();
    p.boat = null;
    p.x = spot.x; p.z = spot.z;
    p.moving = false; p.running = false;
    p.lastMoveAt = Date.now();
    maybeSavePlayerPosition(p, true);
    broadcast('state', publicPlayer(p));
    for (const pid of passengerIds) {
      const q = players.get(pid);
      if (!q) continue;
      q.riding = null;
      const locked = opts.lockedPassengerIds && opts.lockedPassengerIds.has(pid);
      const dest = locked ? nearestUnlockedDockIsland(q, bx, bz) : island;
      const qSpot = locked
        ? disembarkPoint(dest)
        : landingPoint(island,
          spot.x + (Math.random() * 1.6 - 0.8), spot.z + 0.8);
      q.x = qSpot.x; q.z = qSpot.z;
      q.moving = false; q.running = false;
      q.lastMoveAt = Date.now();
      maybeSavePlayerPosition(q, true);
      broadcast('state', publicPlayer(q));
      sendTo(q, 'boat_left', {
        island: dest.id, x: q.x, z: q.z,
        reason: locked ? 'locked' : 'driver',
        lockedIsland: locked ? island.id : null,
        lockedIslandName: locked ? island.name : null,
      });
    }
    return;
  }
  if (p.riding) {
    const driver = players.get(p.riding);
    if (driver && driver.boat) {
      driver.boat.passengers = driver.boat.passengers.filter((id) => id !== p.id);
      syncPassengers(driver);
      broadcast('state', publicPlayer(driver));
    }
    p.riding = null;
  }
  p.x = spot.x; p.z = spot.z;
  p.moving = false; p.running = false;
  p.lastMoveAt = Date.now();
  maybeSavePlayerPosition(p, true);
  broadcast('state', publicPlayer(p));
}
// 運転手が切断・退室・置き換えされたとき、同乗者を最寄りの船着き場へ戻す
function rescuePassengers(driver) {
  if (!driver.boat || !driver.boat.passengers.length) return;
  for (const pid of driver.boat.passengers) {
    const q = players.get(pid);
    if (!q) continue;
    const island = nearestUnlockedDockIsland(q, driver.boat.x, driver.boat.z);
    if (!island) continue;
    const spot = disembarkPoint(island);
    q.riding = null;
    q.x = spot.x; q.z = spot.z;
    q.moving = false; q.running = false;
    q.lastMoveAt = Date.now();
    maybeSavePlayerPosition(q, true);
    broadcast('state', publicPlayer(q));
    sendTo(q, 'boat_left', { island: island.id, x: q.x, z: q.z, reason: 'driver_gone' });
  }
  driver.boat.passengers = [];
}

function setIdle(p) {
  clearTimers(p);
  p.state = 'idle';
  p.moving = false;
  p.running = false;
  p.fish = null;
  p.bobber = null;
  p.biteAt = 0;
  p.hookAt = 0;
  p.shakeCount = 0;
  p.castGiantEventId = null;
  p.castGiantFish = false;
}

function escape(p, reason) {
  p.catchStreak = 0; // コンボは逃げられたらリセット（サーバー判定）
  setIdle(p);
  broadcast('escape', { id: p.id, reason });
  broadcast('state', publicPlayer(p));
}
// コンボボーナス: 連続で釣るほどXPだけ微増（コインは増えない）。
// 3連続+5%／5連続+10%／10連続+15%／20連続以上+20%が上限。
// オート釣りでは付かない（放置でXPを稼げない）。
function comboXpRate(streak) {
  const n = Math.max(0, Math.floor(Number(streak) || 0));
  if (n >= 20) return 0.20;
  if (n >= 10) return 0.15;
  if (n >= 5) return 0.10;
  if (n >= 3) return 0.05;
  return 0;
}

// アタリタイマーを p.biteAt に合わせて（再）設定する。Shakeの前倒しでも使う
function scheduleBite(p) {
  if (p.biteTimer) clearTimeout(p.biteTimer);
  const delay = Math.max(0, p.biteAt - Date.now());
  p.biteTimer = setTimeout(() => {
    if (p.state !== 'waiting' || !players.has(p.id)) return;
    p.state = 'bite';
    // アタリの「！」色分け用にレアリティのティア数値だけ渡す（魚名は伏せる）
    broadcast('bite', { id: p.id, tier: RARITY_TIER[p.fish && p.fish.rarity] ?? 0 });
    broadcast('state', publicPlayer(p));
    p.escapeTimer = setTimeout(() => {
      if (p.state === 'bite' && players.has(p.id)) escape(p, 'late');
    }, HOOK_WINDOW_MS + (p.hookWindowMs || 0) + HOOK_GRACE_MS);
  }, delay);
}

function removePlayer(p, silent, replaced) {
  // 退室・切断・別端末置き換えのいずれでも最後の場所を保存する。
  // スペクテーター中でも p.x/z は通常位置のまま（飛行位置は保存されない）。
  // 船の上なら最寄りの船着き場の下船位置が保存される。
  maybeSavePlayerPosition(p, true);
  clearTimers(p);
  // 運転手が消えたら同乗者を最寄りの船着き場へ戻す（海上に取り残さない）
  if (p.boat) rescuePassengers(p);
  // 同乗者が消えたら運転手の同乗者リストから外す
  if (p.riding) {
    const driver = players.get(p.riding);
    if (driver && driver.boat) {
      driver.boat.passengers = driver.boat.passengers.filter((id) => id !== p.id);
      syncPassengers(driver);
      broadcast('state', publicPlayer(driver));
    }
    p.riding = null;
  }
  if (p.sse) { try { p.sse.end(); } catch (_) {} p.sse = null; }
  players.delete(p.id);
  if (!silent) {
    // replaced=同一アカウントの別端末入室による置き換え退室。
    // 他クライアントはアバターを消すが「帰ったよ」通知は出さない
    // （直後に新入室の通知が来るので二重にうるさくしない）。
    if (!p.spectator) broadcast('leave', { id: p.id, name: p.name, count: visibleCount(), replaced: !!replaced });
  }
}

// 同じDiscordアカウントの別端末・別タブ入室で旧プレイヤーを切断する。
// 釣り中・船の上でもタイマーを止めてから消すので、ウキや船の表示は
// 他クライアント側でアバターごと消え、残らない。
function kickPlayer(p) {
  const message = '別のタブ／端末で入室したため、この画面は切断されました。下のボタンでこの画面から入り直せるよ';
  kickedPlayers.set(p.id, {
    token: p.token, message, expiresAt: Date.now() + KICKED_TTL_MS,
  });
  sendTo(p, 'kicked', { id: p.id, reason: 'another_device', message });
  // kickedイベントをクライアントが処理できるよう、SSEを閉じるまでに
  // 短い猶予を置く（即閉じるとonerrorが先に走り再入室ループの原因になる）。
  // プレイヤー自体は即削除するので人数・アバター表示には影響しない。
  const sse = p.sse;
  p.sse = null;
  removePlayer(p, false, true);
  if (sse) {
    setTimeout(() => { try { sse.end(); } catch (_) {} }, KICKED_SSE_GRACE_MS).unref();
  }
}

// 切断済みプレイヤーIDへのアクセスか（トークン一致＋期限内のみ）
function kickedRecord(body) {
  if (!body || typeof body.playerId !== 'string' || typeof body.token !== 'string') return null;
  const rec = kickedPlayers.get(body.playerId);
  if (!rec) return null;
  if (rec.expiresAt <= Date.now()) { kickedPlayers.delete(body.playerId); return null; }
  if (rec.token !== body.token) return null;
  return rec;
}
function sendKicked(res, rec) {
  return sendJson(res, 409, {
    ok: false, kicked: true, reason: 'another_device',
    message: rec.message, error: rec.message,
  });
}

// 切断・無応答プレイヤーの掃除
setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of kickedPlayers) {
    if (rec.expiresAt <= now) kickedPlayers.delete(id);
  }
  for (const p of [...players.values()]) {
    if (p.sse && (p.sse.destroyed || p.sse.writableEnded)) p.sse = null;
    const idleMs = now - p.lastSeen;
    if (!p.sse && idleMs > PLAYER_IDLE_NO_SSE_MS) removePlayer(p);
    else if (idleMs > PLAYER_IDLE_SSE_MS) removePlayer(p);
    // 定期保存（移動のたびにDBへ書かず、間引き＋移動量で判定）。
    // スペクテーター中は飛行位置を保存しないため対象外。
    else if (!p.spectator) maybeSavePlayerPosition(p, false);
  }
}, PLAYER_SWEEP_MS).unref();

// SSE生存確認（名前付きping。クライアントの無音検知に使う）
setInterval(() => {
  for (const p of players.values()) sendTo(p, 'ping', { t: Date.now() });
}, SSE_PING_MS).unref();

function rateOk(p, key, intervalMs) {
  const now = Date.now();
  if (now - (p.rate[key] || 0) < intervalMs) return false;
  p.rate[key] = now;
  return true;
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (_) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function authPlayer(body) {
  if (!body || typeof body.playerId !== 'string' || typeof body.token !== 'string') return null;
  const p = players.get(body.playerId);
  if (!p || p.token !== body.token) return null;
  return p;
}

// サイズ上限つきで生ボディを読む（セーブ保存用。既定のBODY_LIMITより大きい）
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('too large');
        err.status = 413;
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

// ================= Discordログイン＋アカウント保存 =================
// 環境変数が揃った環境ではログイン必須（入室もサーバー側で強制し、名前は
// Discord表示名で固定）。未設定環境（ローカル開発・テスト）では従来通り
// ゲスト入室可（localStorage保存）。
// 秘密情報はログ・エラー・レスポンスに出さない。
const SAVE_BODY_LIMIT = 64 * 1024;
const SESSION_COOKIE = 'fishing_session';
const STATE_COOKIE = 'fishing_oauth_state';
// ログイン後に戻る場所（管理画面 /admin からログインした場合用）。
// オープンリダイレクト防止のため許可リストの値だけを受け付ける。
const NEXT_COOKIE = 'fishing_oauth_next';
const AUTH_NEXT_ALLOWED = ['/admin'];
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function authConfig() {
  const clientId = (process.env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();
  const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim()
    .replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '');
  const tursoToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
  const sessionSecret = process.env.SESSION_SECRET
    || (clientSecret ? crypto.createHash('sha256').update('fishing-session:' + clientSecret).digest('hex') : '');
  // Discordへの通信をCloudflare Worker（auth-relay）経由にする場合のURL。
  // Renderの共有IPがDiscordのレート制限（429）を受ける回避策。未設定なら直接通信。
  const relayUrl = (process.env.AUTH_RELAY_URL || '').trim().replace(/\/+$/, '');
  // リレー認証キー: SHA-256 hex(Client Secret)。Worker側も同じ計算で照合する。
  const relayKey = clientSecret
    ? crypto.createHash('sha256').update(clientSecret).digest('hex') : '';
  return {
    clientId, clientSecret, tursoUrl, tursoToken, sessionSecret, relayUrl, relayKey,
    configured: !!(clientId && clientSecret && tursoUrl && tursoToken),
  };
}

function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = req.headers.host || 'localhost';
  return { origin: `${proto}://${host}`, secure: proto === 'https' };
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    try { out[key] = decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) { /* ignore */ }
  }
  return out;
}

function cookieHeader(name, value, maxAgeSec, secure) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

// セッションクッキー: base64url(JSON) + '.' + base64url(HMAC-SHA256)
function signSession(user, secret) {
  const payload = b64url(JSON.stringify({
    id: user.id, name: user.name, exp: Date.now() + SESSION_TTL_MS,
    // ルミ版: 新世界メンバー確認済み（w2）のセッションだけ遊べる。
    // w2 が無い既存セッション形式はそのまま読める（後方互換）
    ...(user.w2 === true ? { w2: true } : {}),
  }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest();
  return `${payload}.${b64url(sig)}`;
}

function verifySession(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = b64url(crypto.createHmac('sha256', secret).update(payload).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.id !== 'string' || !/^\d{5,25}$/.test(data.id)) return null;
    if (!Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
    return {
      id: data.id, name: sanitizeText(data.name, 32) || 'ゲスト',
      w2: data.w2 === true,
    };
  } catch (_) {
    return null;
  }
}

function sessionUser(req) {
  const cfg = authConfig();
  if (!cfg.configured) return null;
  return verifySession(parseCookies(req)[SESSION_COOKIE], cfg.sessionSecret);
}
// ルミ版の入室資格: 認証設定済み環境では w2 セッションだけ。
// ゲスト環境（認証未設定）は従来通り入れる（開発・テスト用）。
function lumiAccessDenied(session) {
  return LUMI_MODE && authConfig().configured
    && !(session && session.w2 === true);
}
const LUMI_W2_ERROR = '新世界のメンバー専用だよ。Discordの#新世界のボタンから入ってね';

// ---- ワンタイムログインリンク（Discordの /3d釣り から発行） ----
// カジノ方式: Botが共有秘密 COIN_SYNC_SECRET で HMAC 署名した短命トークンを
// 本人だけに見える形で渡し、確認ページのボタンを押すと通常の
// セッションクッキーを発行する（GETでは消費しない2段階方式）。
// 有効期限5分・nonceで1回限り（再利用は拒否）。署名対象に用途文字列を
// 含めるので、コイン同期APIの秘密そのものとは互換にならない。
const LOGIN_LINK_TTL_SEC = 300;
const usedLoginNonces = new PrefixedMap(); // nonce -> exp(ms)（メモリ用・掃除つき）
let loginNoncesTableReady = null;
function loginLinkSignature(payload, secret) {
  return b64url(crypto.createHmac('sha256', secret)
    .update('fishing-login-link.' + payload).digest());
}
function inspectLoginLinkToken(token, secret) {
  if (!token || !secret || typeof token !== 'string' || token.length > 1024) {
    return { ok: false, reason: 'invalid' };
  }
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return { ok: false, reason: 'invalid' };
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = loginLinkSignature(payload, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid' };
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || !/^\d{5,25}$/.test(String(data.uid || ''))) {
      return { ok: false, reason: 'invalid' };
    }
    if (typeof data.nonce !== 'string' || !/^[0-9a-f]{16,64}$/.test(data.nonce)) {
      return { ok: false, reason: 'invalid' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(data.exp)) return { ok: false, reason: 'invalid' };
    if (data.exp <= nowSec) return { ok: false, reason: 'expired' };
    // 発行側が長すぎる期限を付けても受け付けない（最大10分先まで）
    if (data.exp > nowSec + LOGIN_LINK_TTL_SEC * 2) {
      return { ok: false, reason: 'invalid' };
    }
    return {
      ok: true,
      user: {
        id: String(data.uid),
        name: sanitizeText(data.name, 32) || 'ゲスト',
        nonce: data.nonce,
        expMs: data.exp * 1000,
        // Botが新世界メンバー確認済みの場合のみ "w2": true が入る
        w2: data.w2 === true,
      },
    };
  } catch (_) {
    return { ok: false, reason: 'invalid' };
  }
}
function verifyLoginLinkToken(token, secret) {
  const inspected = inspectLoginLinkToken(token, secret);
  return inspected.ok ? inspected.user : null;
}
// nonceを消費する。既に使われていれば false（再利用拒否）。
// 本番（Turso）はテーブルへINSERTし、主キー競合で再利用を弾くので
// サーバー再起動をまたいでも1回限りが保たれる。
async function consumeLoginNonce(cfg, nonce, expMs) {
  if (memorySaveMode()) {
    const now = Date.now();
    for (const [n, exp] of usedLoginNonces) {
      if (exp <= now) usedLoginNonces.delete(n);
    }
    if (usedLoginNonces.has(nonce)) return false;
    usedLoginNonces.set(nonce, expMs);
    return true;
  }
  if (!loginNoncesTableReady) {
    loginNoncesTableReady = tursoExec(cfg,
      `CREATE TABLE IF NOT EXISTS fishing_login_nonces (
         nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL)`)
      .catch((err) => { loginNoncesTableReady = null; throw err; });
  }
  await loginNoncesTableReady;
  // 期限切れの掃除（失敗してもログイン自体は止めない）
  tursoExec(cfg, 'DELETE FROM fishing_login_nonces WHERE exp < ?',
    [Date.now()]).catch(() => {});
  try {
    await tursoExec(cfg,
      'INSERT INTO fishing_login_nonces (nonce, exp) VALUES (?, ?)',
      [nonce, expMs]);
    return true;
  } catch (err) {
    if (/constraint|unique/i.test(String(err && err.message || ''))) return false;
    throw err;
  }
}
// nonceが使用済みかだけ確認する（消費はしない）。
// 確認ページ（GET）で「使用済み」を先に伝えるために使う。
// DB確認に失敗した場合は false を返し、最終判定はPOST側の消費に任せる。
async function isLoginNonceUsed(cfg, nonce) {
  if (memorySaveMode()) {
    const exp = usedLoginNonces.get(nonce);
    return exp !== undefined && exp > Date.now();
  }
  try {
    if (!loginNoncesTableReady) {
      loginNoncesTableReady = tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_login_nonces (
           nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL)`)
        .catch((err) => { loginNoncesTableReady = null; throw err; });
    }
    await loginNoncesTableReady;
    const out = await tursoExec(cfg,
      'SELECT nonce FROM fishing_login_nonces WHERE nonce = ? AND exp >= ?',
      [nonce, Date.now()]);
    return out.rows.length > 0;
  } catch (_) {
    return false;
  }
}
function escapeHtmlText(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
// ワンタイムリンクの確認ページ。Discordアプリ内ブラウザやリンクプレビュー／
// 先読みがGETを叩いてもnonceを消費しないよう、ログインはボタンのPOSTで
// 初めて確定させる（2段階方式）。
function loginLinkPage({ token, name, error }) {
  const body = error
    ? `<p class="err">${escapeHtmlText(error)}</p>
       <p class="sub">${LUMI_MODE
        ? 'Discordの <code>#新世界</code> のボタンから<br>新しいリンクをもらってね。'
        : 'Discordの株価ボード「🎮遊ぶ」→「🎣 釣り」か、<br>\n       <code>/3d釣り</code> から新しいリンクをもらってね。'}</p>
       <a class="btn ghost" href="/">トップへ戻る</a>`
    : `<p class="sub">${escapeHtmlText(name)} さんとしてログインするよ。<br>
       下のボタンを押すと釣り桟橋に入れるよ。</p>
       <form method="POST" action="/auth/link">
         <input type="hidden" name="t" value="${escapeHtmlText(token)}">
         <button class="btn" type="submit">🎣 釣りに入る</button>
       </form>
       <p class="note">リンクは発行から5分間・1回だけ有効だよ</p>`;
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>よりみち釣り桟橋</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: flex; align-items: center;
    justify-content: center; padding: 20px;
    background: linear-gradient(180deg, #0d2b3e 0%, #123a4d 55%, #1a4a5e 100%);
    color: #fff; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans",
    "Noto Sans JP", sans-serif; }
  .card { width: min(420px, 100%); text-align: center;
    background: rgba(10, 25, 35, 0.72); border: 1px solid rgba(255,255,255,0.14);
    border-radius: 24px; padding: 36px 24px 30px;
    box-shadow: 0 18px 50px rgba(0,0,0,0.45); }
  h1 { font-size: 30px; margin: 0 0 18px; letter-spacing: 0.02em; }
  .sub { font-size: 16px; line-height: 1.7; margin: 0 0 24px; color: #e8f4f8; }
  .err { font-size: 17px; font-weight: 700; line-height: 1.6;
    color: #ffb3c1; margin: 0 0 16px; }
  .note { font-size: 13px; color: rgba(255,255,255,0.65); margin: 16px 0 0; }
  form { margin: 0; }
  .btn { display: block; width: 100%; padding: 17px 20px; border: none;
    border-radius: 999px; background: #55d6f5; color: #0b2a38;
    font-size: 19px; font-weight: 800; cursor: pointer;
    -webkit-tap-highlight-color: transparent; }
  .btn:active { transform: scale(0.98); }
  .btn.ghost { background: rgba(255,255,255,0.12); color: #fff;
    text-decoration: none; font-size: 16px; }
  code { background: rgba(255,255,255,0.14); border-radius: 6px;
    padding: 1px 7px; font-size: 14px; }
</style></head>
<body><main class="card"><h1>🎣 よりみち釣り桟橋</h1>${body}</main></body></html>`;
}

// ---- Turso (libSQL) HTTP pipeline ----
function tursoArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  }
  return { type: 'text', value: String(v) };
}
function tursoValue(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  if (cell.type === 'blob') return null;
  return cell.value;
}

async function tursoExec(cfg, sql, args) {
  // ルミ版は全テーブルへ lumi_ 接頭辞を付けてコイン版と分離する
  // （例: fishing_wallets -> lumi_fishing_wallets）。
  // コイン版は従来テーブル名のまま（既存データ互換）。
  if (LUMI_MODE) {
    sql = String(sql).replace(
      /\bfishing_(accounts|positions|auto_grants|wallets|ledger|bag|quests|gifts|stats|world_defs|login_nonces)\b/g,
      'lumi_fishing_$1');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  let data;
  try {
    const res = await fetch(cfg.tursoUrl + '/v2/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.tursoToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [
          { type: 'execute', stmt: { sql, args: (args || []).map(tursoArg) } },
          { type: 'close' },
        ],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('db http ' + res.status);
    data = await res.json();
  } finally {
    clearTimeout(timer);
  }
  const r = data && data.results && data.results[0];
  if (!r || r.type !== 'ok' || !r.response || r.response.type !== 'execute') {
    const msg = r && r.error && r.error.message ? String(r.error.message).slice(0, 80) : '';
    throw new Error('db sql ' + msg);
  }
  const result = r.response.result || {};
  return {
    cols: (result.cols || []).map((c) => c.name),
    rows: (result.rows || []).map((row) => row.map(tursoValue)),
  };
}

let accountsTableReady = null;
function ensureAccountsTable(cfg) {
  if (!accountsTableReady) {
    accountsTableReady = tursoExec(cfg,
      `CREATE TABLE IF NOT EXISTS fishing_accounts (
         discord_id TEXT PRIMARY KEY,
         name TEXT,
         save_json TEXT,
         updated_at INTEGER
       )`, [])
      .catch((err) => { accountsTableReady = null; throw err; });
  }
  return accountsTableReady;
}

// ---- 最後に辞めた場所の保存（アカウント単位） ----
// 保存先はサーバー側：本番はTursoの fishing_positions、テスト専用
// メモリストア（FISHING_WALLET_STORE=memory）ではメモリ。ゲストは保存しない。
// 位置はサーバーが把握している通常位置だけを保存する（スペクテーターの
// 飛行位置はクライアント側だけのものなので、そもそもサーバーに来ない）。
const memoryPositionStore = new PrefixedMap(); // discord_id -> {island,x,z,rotY,at}
let positionsTableReady = null;
function ensurePositionsTable(cfg) {
  if (!positionsTableReady) {
    positionsTableReady = tursoExec(cfg,
      `CREATE TABLE IF NOT EXISTS fishing_positions (
         discord_id TEXT PRIMARY KEY,
         island TEXT, x REAL, z REAL, rot_y REAL, updated_at INTEGER,
         world_ver INTEGER
       )`, [])
      // 旧テーブルへ world_ver 列を足す（既にあればエラーになるので握りつぶす。
      // 島拡大前の保存位置は world_ver が NULL＝旧配置として移行判定する）
      .then(() => tursoExec(cfg,
        'ALTER TABLE fishing_positions ADD COLUMN world_ver INTEGER', [])
        .catch(() => {}))
      .catch((err) => { positionsTableReady = null; throw err; });
  }
  return positionsTableReady;
}
function positionStoreKind(cfg) {
  if ((process.env.FISHING_WALLET_STORE || '').trim() === 'memory') return 'memory';
  return cfg && cfg.configured ? 'turso' : null;
}
// 保存中の書き込み（退室直後の再入室で古い位置を読まないよう、
// 読み込み前に完了を待つ）
const pendingPositionSaves = new Map(); // discord_id -> Promise
function savePosition(discordId, pos) {
  if (!discordId || !pos) return Promise.resolve();
  const cfg = authConfig();
  const kind = positionStoreKind(cfg);
  if (!kind) return Promise.resolve();
  const record = {
    island: pos.island, x: pos.x, z: pos.z, rotY: pos.rotY || 0, at: Date.now(),
    worldVer: WORLD_VER,
  };
  let run;
  if (kind === 'memory') {
    memoryPositionStore.set(discordId, record);
    run = Promise.resolve();
  } else {
    run = (async () => {
      await ensurePositionsTable(cfg);
      await tursoExec(cfg,
        `INSERT INTO fishing_positions
           (discord_id, island, x, z, rot_y, updated_at, world_ver)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(discord_id) DO UPDATE SET
           island = excluded.island, x = excluded.x, z = excluded.z,
           rot_y = excluded.rot_y, updated_at = excluded.updated_at,
           world_ver = excluded.world_ver`,
        [discordId, record.island, record.x, record.z, record.rotY,
          record.at, record.worldVer]);
    })().catch(() => { /* 保存失敗でもゲームは止めない */ });
  }
  pendingPositionSaves.set(discordId, run);
  run.finally(() => {
    if (pendingPositionSaves.get(discordId) === run) pendingPositionSaves.delete(discordId);
  });
  return run;
}
async function loadPosition(discordId) {
  if (!discordId) return null;
  const pending = pendingPositionSaves.get(discordId);
  if (pending) await pending.catch(() => {});
  const cfg = authConfig();
  const kind = positionStoreKind(cfg);
  if (!kind) return null;
  try {
    if (kind === 'memory') {
      const rec = memoryPositionStore.get(discordId);
      return rec ? { ...rec } : null;
    }
    await ensurePositionsTable(cfg);
    const out = await tursoExec(cfg,
      'SELECT island, x, z, rot_y, world_ver FROM fishing_positions WHERE discord_id = ?',
      [discordId]);
    const r = out.rows[0];
    if (!r) return null;
    return { island: r[0], x: r[1], z: r[2], rotY: r[3], worldVer: r[4] };
  } catch (_) {
    return null; // DB障害時は初期位置で続行
  }
}
// ---- オート釣りの付与（運営＝管理者の判断で付与された人だけ使える） ----
// 永続化は位置保存と同じ方式：本番はTurso（fishing_auto_grants）、
// テスト用メモリストアではメモリ。判定の正本はサーバー側のこの集合で、
// クライアント申告は信用しない。
const memoryAutoGrants = new PrefixedSet(); // discord_id
let autoGrantsTableReady = null;
function ensureAutoGrantsTable(cfg) {
  if (!autoGrantsTableReady) {
    autoGrantsTableReady = tursoExec(cfg,
      `CREATE TABLE IF NOT EXISTS fishing_auto_grants (
         discord_id TEXT PRIMARY KEY,
         granted_by TEXT, updated_at INTEGER
       )`, [])
      .catch((err) => { autoGrantsTableReady = null; throw err; });
  }
  return autoGrantsTableReady;
}
async function loadAutoGrant(discordId) {
  if (LUMI_MODE) return false; // ルミ版はオート釣り無効
  if (!discordId) return false;
  if (memoryAutoGrants.has(discordId)) return true;
  const cfg = authConfig();
  if (positionStoreKind(cfg) !== 'turso') return false;
  try {
    await ensureAutoGrantsTable(cfg);
    const out = await tursoExec(cfg,
      'SELECT discord_id FROM fishing_auto_grants WHERE discord_id = ?',
      [discordId]);
    if (out.rows.length) { memoryAutoGrants.add(discordId); return true; }
  } catch (_) { /* DB障害時は未付与扱いで続行 */ }
  return false;
}
async function saveAutoGrant(discordId, granted, grantedBy) {
  if (LUMI_MODE) return; // ルミ版はオート釣り無効（付与もしない）
  if (granted) memoryAutoGrants.add(discordId);
  else memoryAutoGrants.delete(discordId);
  const cfg = authConfig();
  if (positionStoreKind(cfg) !== 'turso') return;
  await ensureAutoGrantsTable(cfg);
  if (granted) {
    await tursoExec(cfg,
      `INSERT INTO fishing_auto_grants (discord_id, granted_by, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(discord_id) DO UPDATE SET
         granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
      [discordId, grantedBy || null, Date.now()]);
  } else {
    await tursoExec(cfg,
      'DELETE FROM fishing_auto_grants WHERE discord_id = ?', [discordId]);
  }
}
// ---- エンチャント石の所持数（手持ち・譲渡のサーバー検証用） ----
// 石の正本はセーブ（save.stones）。譲渡時はサーバーがセーブを読み書きして
// 増減させる（クライアントは譲渡前にクラウド保存をflushし、結果の所持数を
// 受け取って自分のセーブへ反映する）。テスト用メモリストアではメモリに
// セーブを保持する（/api/save も同じ場所を使う）。
const memoryAccountSaves = new PrefixedMap(); // discord_id -> {save, updatedAt}
function memorySaveMode() {
  return (process.env.FISHING_WALLET_STORE || '').trim() === 'memory';
}
async function readAccountSave(discordId) {
  if (memorySaveMode()) {
    const rec = memoryAccountSaves.get(discordId);
    return rec ? { save: rec.save, updatedAt: rec.updatedAt } : null;
  }
  const cfg = authConfig();
  if (!cfg.configured) return null;
  await ensureAccountsTable(cfg);
  const out = await tursoExec(cfg,
    'SELECT save_json, updated_at FROM fishing_accounts WHERE discord_id = ?',
    [discordId]);
  const row = out.rows[0];
  if (!row || row[0] === null || row[0] === undefined) return null;
  let save = null;
  try { save = JSON.parse(row[0]); } catch (_) { save = null; }
  return save ? { save, updatedAt: row[1] } : null;
}
async function writeAccountSave(discordId, name, save) {
  const updatedAt = Date.now();
  if (memorySaveMode()) {
    memoryAccountSaves.set(discordId, { save, updatedAt });
    return updatedAt;
  }
  const cfg = authConfig();
  await ensureAccountsTable(cfg);
  await tursoExec(cfg,
    `INSERT INTO fishing_accounts (discord_id, name, save_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(discord_id) DO UPDATE SET
       name = excluded.name,
       save_json = excluded.save_json,
       updated_at = excluded.updated_at`,
    [discordId, name || null, JSON.stringify(save), updatedAt]);
  return updatedAt;
}
function stonesOfSave(save) {
  const n = Math.floor(Number(save && save.stones));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
// 保存位置の検証：島が現存し、歩行可能範囲内で、保存島と一致する場合のみ採用。
// 島削除・範囲外・海上などは null（初期位置へ）。
// 2026-12-15に島の間隔を広げたため、それ以前の絶対座標で保存された位置は
// 旧原点からの島ローカル座標として読み替えて新しい島位置へ移行する。
const LEGACY_ISLAND_ORIGINS = {
  // ポータル化前の第2章6島（旧配置で保存された位置を新配置へ移行する）
  shonyu: { ox: -300, oz: -215 },
  sakyu: { ox: -150, oz: -300 },
  momiji: { ox: 30, oz: -330 },
  kyokko: { ox: 215, oz: -300 },
  iseki: { ox: 300, oz: -175 },
  tenku: { ox: 310, oz: 55 },
  yunagi: { ox: 80, oz: 0 },
  hoshikuzu: { ox: -55, oz: -75 },
  sango: { ox: 85, oz: -90 },
  kazan: { ox: -95, oz: 55 },
};
// 島拡大（2026-12-18）前の島中心。保存位置（world_ver<2）と
// カスタム島定義（worldVer<2）の移行に使う。
const PRE_SCALE_ISLAND_ORIGINS = {
  home: { ox: 0, oz: 0 }, yunagi: { ox: 130, oz: 0 },
  hoshikuzu: { ox: -90, oz: -120 }, sango: { ox: 140, oz: -145 },
  kazan: { ox: -155, oz: 90 }, yuki: { ox: 10, oz: -215 },
  sakura: { ox: 270, oz: -40 }, kinoko: { ox: 250, oz: 135 },
  rai: { ox: -40, oz: 215 }, ryu: { ox: -285, oz: -60 },
  shonyu: { ox: -400, oz: 720 }, sakyu: { ox: -240, oz: 720 },
  momiji: { ox: -80, oz: 720 }, kyokko: { ox: 80, oz: 720 },
  iseki: { ox: 240, oz: 720 }, tenku: { ox: 400, oz: 720 },
};
// 崖面など急斜面の上に保存されていたら、近くの平らで安全な場所へ寄せる
function findSafeSpotNear(x, z) {
  const grad = terrainGradientAt(x, z);
  if (Math.hypot(grad.x, grad.z) <= MAX_SLOPE
      && !insideObstacle(x, z) && !inPond(x, z)) return { x, z };
  for (const r of [2, 4, 7, 11, 16, 24]) {
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const cx = x + Math.cos(a) * r, cz = z + Math.sin(a) * r;
      if (!inWalkArea(cx, cz) || insideObstacle(cx, cz) || inPond(cx, cz)) continue;
      const g = terrainGradientAt(cx, cz);
      if (Math.hypot(g.x, g.z) <= MAX_SLOPE) return { x: cx, z: cz };
    }
  }
  return null;
}
function validateSavedPosition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // ルミ版: 保存位置がよりみち島以外なら広場へ寄せる
  if (LUMI_MODE && raw.island && raw.island !== 'home') {
    const spot = plazaPoint(islandById('home'));
    return { island: 'home', x: spot.x, z: spot.z, rotY: 0 };
  }
  let x = Number(raw.x);
  let z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  if (raw.island && !islandById(raw.island)) return null;
  const isl = raw.island ? islandById(raw.island) : null;
  // 島拡大前の保存位置（world_ver が無い／1以下）は、旧島中心からの
  // ローカル座標を3倍して新配置へ移行する。深海・水中ゾーンは
  // 旧座標（深海220,400／水中0,400）からの相対位置のまま新ゾーンへ移す。
  // DBの旧レコードは world_ver が NULL（列追加前）＝旧配置として移行する。
  // 一方、現在セッションの復元位置（safePlayerPosition）は worldVer キー
  // 自体が無く新配置なので移行しない。undefined と null を区別する。
  const explicitOld = raw.worldVer === null
    || (raw.worldVer !== undefined && Number(raw.worldVer) < WORLD_VER);
  const migrateOld = () => {
    if (LUMI_MODE) {
      // ルミ版の島縮小（worldVer が明示され3未満＝3倍配置の保存位置）:
      // 島ローカル座標を1/3にして移行する。worldVerキー無し（現在
      // セッションの復元位置）は explicitOld にならず移行しない。
      // 移行後の障害物内・池内・急斜面は下の安全寄せを通す。
      const home = isl || islandById('home');
      if (!home) return false;
      const lx = x - home.ox, lz = z - home.oz;
      // 3倍配置の歩行範囲（桟橋 x±46.5/z-0.6..15、島 x±99/z11.4..135.6）内だけ移行
      const inOldPier = Math.abs(lx) <= 46.5 && lz >= -0.6 && lz <= 15;
      const inOldLand = Math.abs(lx) <= 99 && lz >= 11.4 && lz <= 135.6;
      if (!inOldPier && !inOldLand) return false;
      x = home.ox + lx * LAYOUT_K;
      z = home.oz + lz * LAYOUT_K;
      return true;
    }
    if (!isl) return false;
    if (isl.id === DEEP_ISLAND.id || isl.id === ABYSS_ISLAND.id) {
      const old = isl.id === DEEP_ISLAND.id ? { ox: 0, oz: 400 } : { ox: 220, oz: 400 };
      const lx = x - old.ox, lz = z - old.oz;
      if (Math.abs(lx) > 34 || Math.abs(lz) > 24) return false;
      x = isl.ox + lx; z = isl.oz + lz;
      return true;
    }
    const old = PRE_SCALE_ISLAND_ORIGINS[isl.id];
    // カスタム島は中心を2.5倍展開したので、旧中心は新中心÷2.5で逆算できる
    const oldOx = old ? old.ox : isl.ox / CENTER_SPREAD;
    const oldOz = old ? old.oz : isl.oz / CENTER_SPREAD;
    const lx = x - oldOx, lz = z - oldOz;
    // 旧配置の歩行範囲（桟橋 x±15.5/z-0.2..5、島 x±33/z3.8..45.2）内だけ移行
    const inOldPier = Math.abs(lx) <= 15.5 && lz >= -0.2 && lz <= 5;
    const inOldLand = Math.abs(lx) <= 33 && lz >= 3.8 && lz <= 45.2;
    if (!inOldPier && !inOldLand) return false;
    x = isl.ox + lx * ISLAND_SCALE;
    z = isl.oz + lz * ISLAND_SCALE;
    return true;
  };
  let hit = islandAt(x, z);
  if (explicitOld) {
    if (!migrateOld()) return null;
    hit = islandAt(x, z);
  } else if (!LUMI_MODE && ((!hit || (isl && hit.island.id !== isl.id)) && isl)) {
    // ルミ版は版情報なし＝現在セッションの新配置なので旧配置移行を試さない
    // 版情報が無く新配置でも合わない場合は旧配置として移行を試す
    // （それ以前の旧々配置 LEGACY_ISLAND_ORIGINS もここで拾う）
    if (!migrateOld() && LEGACY_ISLAND_ORIGINS[isl.id]) {
      const old = LEGACY_ISLAND_ORIGINS[isl.id];
      const lx = x - old.ox, lz = z - old.oz;
      if (lx >= -30 && lx <= 30 && lz >= -0.2 && lz <= 42) {
        x = isl.ox + lx * ISLAND_SCALE;
        z = isl.oz + lz * ISLAND_SCALE;
      }
    }
    hit = islandAt(x, z);
  }
  if (!hit || !hit.island) return null;
  if (raw.island && raw.island !== hit.island.id) return null;
  // 障害物の中に保存されていたら外へ押し戻す（貫通したまま始まらない）。
  // 重なった障害物で押し出し切れない場合は近くの安全な場所を探す。
  let resolved = resolveWalkMove({ x, z }, { x, z });
  if (insideObstacle(resolved.x, resolved.z) || inPond(resolved.x, resolved.z)) {
    resolved = findSafeSpotNear(x, z);
    if (!resolved) return null;
  }
  const safe = findSafeSpotNear(resolved.x, resolved.z);
  if (!safe) return null;
  resolved = safe;
  // 小数2桁への丸めで障害物へ戻らないよう、丸めた後も確認して押し直す
  for (let i = 0; i < 4; i++) {
    const rx = Math.round(resolved.x * 100) / 100;
    const rz = Math.round(resolved.z * 100) / 100;
    if (!insideObstacle(rx, rz) && !inPond(rx, rz)) { resolved = { x: rx, z: rz }; break; }
    const again = findSafeSpotNear(rx + 0.6, rz + 0.6)
      || findSafeSpotNear(rx - 0.6, rz - 0.6);
    if (!again) return null;
    resolved = again;
    if (i === 3) return null;
  }
  const rotY = Number(raw.rotY);
  return {
    island: hit.island.id,
    x: resolved.x,
    z: resolved.z,
    rotY: Number.isFinite(rotY) ? Math.round(normalizeAngle(rotY) * 1000) / 1000 : 0,
  };
}
// プレイヤーの「安全な保存位置」。船の上（運転・同乗）なら船の現在位置に
// 最も近い島の船着き場の下船位置、歩行範囲外なら保存しない。
function safePlayerPosition(p) {
  if (p.boat || p.riding) {
    const driver = p.boat ? p : players.get(p.riding);
    const bx = driver && driver.boat ? driver.boat.x : p.x;
    const bz = driver && driver.boat ? driver.boat.z : p.z;
    const dest = nearestUnlockedDockIsland(p, bx, bz) || islandById('home');
    if (!dest) return null;
    const spot = disembarkPoint(dest);
    return { island: dest.id, x: spot.x, z: spot.z, rotY: p.rotY || 0 };
  }
  const hit = islandAt(p.x, p.z);
  if (!hit || !hit.island) return null;
  return { island: hit.island.id, x: p.x, z: p.z, rotY: p.rotY || 0 };
}
const POSITION_SAVE_INTERVAL_MS = 10000;
function maybeSavePlayerPosition(p, force) {
  if (!p.discordId) return;
  const pos = safePlayerPosition(p);
  if (!pos) return;
  const now = Date.now();
  const last = p.lastSavedPos;
  const moved = !last || last.island !== pos.island
    || Math.hypot(last.x - pos.x, last.z - pos.z) > 0.5
    || Math.abs(normalizeAngle((last.rotY || 0) - pos.rotY)) > 0.2;
  if (!force && (!moved || now - (p.lastPosSaveAt || 0) < POSITION_SAVE_INTERVAL_MS)) return;
  if (force && !moved && last) return;
  p.lastSavedPos = pos;
  p.lastPosSaveAt = now;
  savePosition(p.discordId, pos);
}

async function fetchWithTimeout(url, options, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ================= コイン統一（Discordコイン） =================
// Webコインは廃止し、残高の正本はDiscord Bot側 economy（state/economy.json）。
// 釣りサーバーはTursoに「最後にBotと同期した確定残高＋未同期の台帳」を持ち、
// 売却・購入はサーバー取引として台帳に記録する。Botが定期的に台帳を取りに来て
// Discord残高へ反映し、確定残高を送り返す（/api/coin-sync/*）。
// 同期APIの認証は共有秘密 COIN_SYNC_SECRET（Render環境変数とBot側設定に同じ値）。
// Botトークンを提示させる方式は、管理者権限級のトークンを毎回外部サーバーへ
// 送ることになるため採らない。未設定時は同期APIだけ503になり、釣り自体と
// 台帳の蓄積は続く（復旧後に同期される）。
// FISHING_WALLET_STORE=memory はテスト専用（本番では設定しない）。
const BAG_MAX = 40;

function coinSyncSecret() {
  return (process.env.COIN_SYNC_SECRET || '').trim();
}
function walletStoreKind(cfg) {
  if ((process.env.FISHING_WALLET_STORE || '').trim() === 'memory') return 'memory';
  return cfg.configured ? 'turso' : null;
}

// ---- インメモリストア（テスト専用） ----
const memoryWalletStore = {
  wallets: new PrefixedMap(), // discord_id -> row
  ledger: new PrefixedMap(), // tx_id -> entry
  bag: new PrefixedMap(), // id -> record
};
const memoryStore = {
  async getWallet(user) {
    let w = memoryWalletStore.wallets.get(user.id);
    if (!w) {
      w = {
        discord_id: user.id, name: user.name, confirmed_balance: null,
        migrated_at: null, last_sync_at: null, updated_at: Date.now(),
      };
      memoryWalletStore.wallets.set(user.id, w);
    } else if (user.name) w.name = user.name;
    return { ...w };
  },
  async listBag(uid) {
    return [...memoryWalletStore.bag.values()]
      .filter((r) => r.discord_id === uid && !r.sold_at)
      .sort((a, b) => a.created_at - b.created_at)
      .map((r) => ({ ...r, fish: JSON.parse(r.fish_json) }));
  },
  async addBag(uid, fish) {
    const bag = await this.listBag(uid);
    if (bag.length >= BAG_MAX) return null;
    const rec = {
      id: crypto.randomBytes(8).toString('hex'), discord_id: uid,
      fish_json: JSON.stringify(fish), price: fish.price,
      created_at: Date.now(), sold_at: null,
    };
    memoryWalletStore.bag.set(rec.id, rec);
    return { ...rec, fish };
  },
  // 売却済みを含む全バッグ記録（島解放の釣果統計の初期移行に使う）
  async listBagHistory(uid) {
    return [...memoryWalletStore.bag.values()]
      .filter((r) => r.discord_id === uid)
      .sort((a, b) => a.created_at - b.created_at)
      .map((r) => ({ ...r, fish: JSON.parse(r.fish_json) }));
  },
  async markSold(uid, ids) {
    for (const id of ids) {
      const rec = memoryWalletStore.bag.get(id);
      if (rec && rec.discord_id === uid && !rec.sold_at) rec.sold_at = Date.now();
    }
  },
  async updateBag(uid, id, fish, price) {
    const rec = memoryWalletStore.bag.get(id);
    if (!rec || rec.discord_id !== uid || rec.sold_at) return false;
    rec.fish_json = JSON.stringify(fish);
    rec.price = price;
    return true;
  },
  async pendingDelta(uid) {
    let sum = 0;
    for (const e of memoryWalletStore.ledger.values()) {
      if (e.discord_id === uid && !e.synced_at) sum += e.delta;
    }
    return sum;
  },
  async getTx(txId) {
    const e = memoryWalletStore.ledger.get(txId);
    return e ? { ...e } : null;
  },
  async insertLedger(entry) {
    if (memoryWalletStore.ledger.has(entry.tx_id)) return false;
    memoryWalletStore.ledger.set(entry.tx_id, { ...entry });
    return true;
  },
  async setMigrated(uid, at) {
    const w = memoryWalletStore.wallets.get(uid);
    if (w) { w.migrated_at = at; w.updated_at = at; }
  },
  async syncPending(limit) {
    const entries = [...memoryWalletStore.ledger.values()]
      .filter((e) => !e.synced_at)
      .sort((a, b) => a.created_at - b.created_at)
      .slice(0, limit)
      .map((e) => ({ ...e }));
    const wallets = [...memoryWalletStore.wallets.values()]
      .map((w) => ({ id: w.discord_id, name: w.name }));
    return { entries, wallets };
  },
  async syncConfirm(users, ackTxIds) {
    const now = Date.now();
    for (const u of users) {
      let w = memoryWalletStore.wallets.get(u.id);
      if (!w) {
        w = {
          discord_id: u.id, name: u.name || '', confirmed_balance: null,
          migrated_at: null, last_sync_at: null, updated_at: now,
        };
        memoryWalletStore.wallets.set(u.id, w);
      }
      if (u.name) w.name = u.name;
      w.confirmed_balance = u.balance;
      w.balance_text = u.balanceText || null;
      w.last_sync_at = now;
      w.updated_at = now;
    }
    for (const txId of ackTxIds) {
      const e = memoryWalletStore.ledger.get(txId);
      if (e && !e.synced_at) e.synced_at = now;
    }
  },
};

// ---- Tursoストア（本番） ----
let walletTablesReady = null;
function ensureWalletTables(cfg) {
  if (!walletTablesReady) {
    walletTablesReady = (async () => {
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_wallets (
           discord_id TEXT PRIMARY KEY, name TEXT,
           confirmed_balance INTEGER, migrated_at INTEGER,
           last_sync_at INTEGER, updated_at INTEGER
         )`, []);
      try {
        await tursoExec(cfg,
          'ALTER TABLE fishing_wallets ADD COLUMN balance_text TEXT', []);
      } catch (_) { /* column already exists */ }
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_ledger (
           tx_id TEXT PRIMARY KEY, discord_id TEXT, delta INTEGER,
           kind TEXT, detail TEXT, created_at INTEGER,
           synced_at INTEGER, result_json TEXT
         )`, []);
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_bag (
           id TEXT PRIMARY KEY, discord_id TEXT, fish_json TEXT,
           price INTEGER, created_at INTEGER, sold_at INTEGER
         )`, []);
    })().catch((err) => { walletTablesReady = null; throw err; });
  }
  return walletTablesReady;
}
function tursoStore(cfg) {
  const exec = async (sql, args) => {
    await ensureWalletTables(cfg);
    return tursoExec(cfg, sql, args);
  };
  return {
    async getWallet(user) {
      await exec(
        `INSERT INTO fishing_wallets (discord_id, name, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name`,
        [user.id, user.name, Date.now()]);
      const out = await exec(
        `SELECT discord_id, name, confirmed_balance, migrated_at,
                last_sync_at, updated_at, balance_text
         FROM fishing_wallets WHERE discord_id = ?`, [user.id]);
      const r = out.rows[0];
      return {
        discord_id: r[0], name: r[1], confirmed_balance: r[2],
        balance_text: r[6] || null,
        migrated_at: r[3], last_sync_at: r[4], updated_at: r[5],
      };
    },
    async listBag(uid) {
      const out = await exec(
        `SELECT id, fish_json, price, created_at FROM fishing_bag
         WHERE discord_id = ? AND sold_at IS NULL ORDER BY created_at ASC`,
        [uid]);
      return out.rows.map((r) => {
        let fish = {};
        try { fish = JSON.parse(r[1]); } catch (_) { fish = {}; }
        return {
          id: r[0], discord_id: uid, fish, fish_json: r[1],
          price: r[2], created_at: r[3], sold_at: null,
        };
      });
    },
    async addBag(uid, fish) {
      const bag = await this.listBag(uid);
      if (bag.length >= BAG_MAX) return null;
      const rec = {
        id: crypto.randomBytes(8).toString('hex'), discord_id: uid,
        fish_json: JSON.stringify(fish), price: fish.price,
        created_at: Date.now(), sold_at: null,
      };
      await exec(
        `INSERT INTO fishing_bag (id, discord_id, fish_json, price, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [rec.id, uid, rec.fish_json, rec.price, rec.created_at]);
      return { ...rec, fish };
    },
    async listBagHistory(uid) {
      const out = await exec(
        `SELECT id, fish_json, price, created_at, sold_at FROM fishing_bag
         WHERE discord_id = ? ORDER BY created_at ASC`, [uid]);
      return out.rows.map((r) => {
        let fish = {};
        try { fish = JSON.parse(r[1]); } catch (_) { fish = {}; }
        return {
          id: r[0], discord_id: uid, fish, fish_json: r[1],
          price: r[2], created_at: r[3], sold_at: r[4],
        };
      });
    },
    async markSold(uid, ids) {
      for (const id of ids) {
        await exec(
          `UPDATE fishing_bag SET sold_at = ?
           WHERE id = ? AND discord_id = ? AND sold_at IS NULL`,
          [Date.now(), id, uid]);
      }
    },
    async updateBag(uid, id, fish, price) {
      const out = await exec(
        `UPDATE fishing_bag SET fish_json = ?, price = ?
         WHERE id = ? AND discord_id = ? AND sold_at IS NULL`,
        [JSON.stringify(fish), price, id, uid]);
      return true;
    },
    async pendingDelta(uid) {
      const out = await exec(
        `SELECT COALESCE(SUM(delta), 0) FROM fishing_ledger
         WHERE discord_id = ? AND synced_at IS NULL`, [uid]);
      return Number(out.rows[0][0]) || 0;
    },
    async getTx(txId) {
      const out = await exec(
        `SELECT tx_id, discord_id, delta, kind, detail, created_at,
                synced_at, result_json
         FROM fishing_ledger WHERE tx_id = ?`, [txId]);
      const r = out.rows[0];
      if (!r) return null;
      return {
        tx_id: r[0], discord_id: r[1], delta: r[2], kind: r[3],
        detail: r[4], created_at: r[5], synced_at: r[6], result_json: r[7],
      };
    },
    async insertLedger(entry) {
      const existing = await this.getTx(entry.tx_id);
      if (existing) return false;
      await exec(
        `INSERT INTO fishing_ledger
           (tx_id, discord_id, delta, kind, detail, created_at, result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [entry.tx_id, entry.discord_id, entry.delta, entry.kind,
         entry.detail, entry.created_at, entry.result_json || null]);
      return true;
    },
    async setMigrated(uid, at) {
      await exec(
        'UPDATE fishing_wallets SET migrated_at = ?, updated_at = ? WHERE discord_id = ?',
        [at, at, uid]);
    },
    async syncPending(limit) {
      const out = await exec(
        `SELECT tx_id, discord_id, delta, kind, detail, created_at
         FROM fishing_ledger WHERE synced_at IS NULL
         ORDER BY created_at ASC LIMIT ?`, [limit]);
      const wout = await exec(
        'SELECT discord_id, name FROM fishing_wallets', []);
      return {
        entries: out.rows.map((r) => ({
          tx_id: r[0], discord_id: r[1], delta: r[2], kind: r[3],
          detail: r[4], created_at: r[5],
        })),
        wallets: wout.rows.map((r) => ({ id: r[0], name: r[1] })),
      };
    },
    async syncConfirm(users, ackTxIds) {
      const now = Date.now();
      for (const u of users) {
        await exec(
          `INSERT INTO fishing_wallets
             (discord_id, name, confirmed_balance, last_sync_at,
              updated_at, balance_text)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(discord_id) DO UPDATE SET
             name = COALESCE(excluded.name, fishing_wallets.name),
             confirmed_balance = excluded.confirmed_balance,
             balance_text = excluded.balance_text,
             last_sync_at = excluded.last_sync_at,
             updated_at = excluded.updated_at`,
          [u.id, u.name || null, u.balance, now, now,
           u.balanceText || null]);
      }
      for (const txId of ackTxIds) {
        await exec(
          'UPDATE fishing_ledger SET synced_at = ? WHERE tx_id = ? AND synced_at IS NULL',
          [now, txId]);
      }
    },
  };
}
function walletStore(cfg) {
  const kind = walletStoreKind(cfg);
  if (kind === 'memory') return memoryStore;
  if (kind === 'turso') return tursoStore(cfg);
  return null;
}

// 同一ユーザーの取引を直列化（残高チェックと台帳記録の競合防止）
const walletLocks = new Map();
function withWalletLock(uid, fn) {
  const prev = walletLocks.get(uid) || Promise.resolve();
  const run = prev.then(fn, fn);
  walletLocks.set(uid, run.catch(() => {}));
  return run;
}

function publicBagFish(rec) {
  const f = rec.fish || {};
  // 旧記録（単一変異）も mutations 配列へ寄せて返す。mutationMult は
  // 合計倍率（30倍上限）で、旧記録ではそのまま単一変異の倍率になる。
  const entries = fishMutationEntries(f);
  const totalMult = entries.length ? mutationTotalMult(entries)
    : (f.mutationMult || f.variantMult || 1);
  return {
    id: rec.id, name: f.name, rarity: f.rarity,
    mutations: entries.map((v) => ({ name: v[0], mult: v[1] })),
    mutation: entries.length ? entries[0][0] : (f.mutation || f.variant || 'なし'),
    mutation2: entries.length > 1 ? entries[1][0] : null,
    mutationMult: totalMult,
    variant: entries.length ? entries[0][0] : (f.variant || f.mutation || 'なし'),
    variant2: entries.length > 1 ? entries[1][0] : null,
    variantMult: totalMult,
    size: f.size, sizeFactor: f.sizeFactor, value: f.value,
    weightKg: f.weightKg, price: rec.price, at: rec.created_at,
    locked: !!f.locked, appraised: f.appraised || 0,
  };
}
async function walletView(store, user) {
  const w = await store.getWallet(user);
  const pendingDelta = await store.pendingDelta(user.id);
  const bag = await store.listBag(user.id);
  const confirmed = (w.confirmed_balance === null || w.confirmed_balance === undefined)
    ? null : Number(w.confirmed_balance);
  return {
    ok: true,
    balance: (confirmed || 0) + pendingDelta,
    balanceText: w.balance_text || null,
    confirmedBalance: confirmed,
    pendingDelta,
    bag: bag.map(publicBagFish),
    bagMax: BAG_MAX,
    migrated: !!w.migrated_at,
    lastSyncAt: w.last_sync_at || null,
    syncConfigured: !!coinSyncSecret(),
  };
}
function validTxId(v) {
  return (typeof v === 'string' && /^[A-Za-z0-9:_-]{8,80}$/.test(v)) ? v : null;
}
// 取引IDの冪等判定。同じ取引の再送（同一ユーザー・同一種別・同一内容）
// だけを duplicate として保存済み結果を返し、それ以外の再利用
// （別ユーザー／別種別／別商品・別魚など内容違い／結果なし台帳の流用）は
// conflict として取引を成立させない。内容は result_json 内の
// _txFingerprint で照合し、指紋のない旧台帳は legacyMatch（明細・金額等）
// で照合する。
function txConflict() {
  return {
    status: 409,
    data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' },
  };
}
function publicTxResult(result) {
  const { _txFingerprint, ...rest } = result;
  return rest;
}
async function txReplay(store, txId, uid, expect) {
  if (!txId) return null;
  const tx = await store.getTx(txId);
  if (!tx) return null;
  if (tx.discord_id !== uid || tx.kind !== expect.kind) return { conflict: true };
  if (!tx.result_json) {
    // クエスト報酬など結果JSONのない旧台帳は、明細・金額が一致する
    // 場合だけ「支払い済み」として扱う（呼び出し側で確定処理をする）
    if (expect.legacyMatch && expect.legacyMatch(tx, null)) {
      return { paidNoResult: true, tx };
    }
    return { conflict: true };
  }
  let result;
  try { result = JSON.parse(tx.result_json); } catch (_) { return { conflict: true }; }
  if (result._txFingerprint !== undefined) {
    if (result._txFingerprint !== expect.fingerprint) return { conflict: true };
  } else if (expect.legacyMatch && !expect.legacyMatch(tx, result)) {
    return { conflict: true };
  }
  return { dup: { ...publicTxResult(result), duplicate: true } };
}
// 台帳挿入。既存IDで挿入できなければ false（取引は成立させない）。
// Turso側は主キー競合で例外になるため、台帳が存在すれば false に寄せる。
// DB障害など台帳が無いままの失敗は例外のまま伝播させる（500）。
async function insertLedgerChecked(store, entry) {
  try {
    return await store.insertLedger(entry);
  } catch (err) {
    const tx = await store.getTx(entry.tx_id).catch(() => null);
    if (tx) return false;
    throw err;
  }
}

// 売却：サーバー記録のある魚だけ。金額は記録時のサーバー計算価格。
async function walletSell(store, user, body) {
  const txId = validTxId(body.txId) || ('sell:' + crypto.randomBytes(8).toString('hex'));
  return withWalletLock(user.id, async () => {
    const fingerprint = body.all === true ? 'sell:all'
      : 'sell:' + [...new Set((Array.isArray(body.fishIds) ? body.fishIds : [])
        .filter((x) => typeof x === 'string'))].sort().join(',');
    const replay = await txReplay(store, txId, user.id, {
      kind: 'sell', fingerprint, legacyMatch: () => true,
    });
    if (replay && replay.dup) return { status: 200, data: replay.dup };
    if (replay) return txConflict();
    const bag = await store.listBag(user.id);
    let targets;
    if (body.all === true) {
      // 保存（ロック）中の魚は「全て売る」でも売られない
      targets = bag.filter((r) => !(r.fish && r.fish.locked));
    } else if (Array.isArray(body.fishIds) && body.fishIds.length) {
      const ids = [...new Set(body.fishIds.filter((x) => typeof x === 'string'))];
      targets = ids.map((id) => bag.find((r) => r.id === id));
      if (targets.some((t) => !t)) {
        return { status: 400, data: { ok: false, error: '記録のない魚は売れないよ' } };
      }
      if (targets.some((t) => t.fish && t.fish.locked)) {
        return { status: 409, data: { ok: false, error: '保存中の魚は売れないよ（🔒を外してね）' } };
      }
    } else {
      return { status: 400, data: { ok: false, error: '売る魚が指定されていない' } };
    }
    if (!targets.length) {
      return { status: 400, data: { ok: false, error: bag.length ? '売れる魚がないよ（保存中の魚だけ）' : 'バッグは空っぽだよ' } };
    }
    const total = targets.reduce((sum, r) => sum + r.price, 0);
    const before = await walletView(store, user);
    const names = targets.slice(0, 3).map((r) => (r.fish && r.fish.name) || '魚').join('・');
    const detail = targets.length > 3 ? `${names}ほか${targets.length}匹` : `${names} ${targets.length}匹`;
    const result = {
      ...before, balance: before.balance + total,
      pendingDelta: before.pendingDelta + total,
      bag: before.bag.filter((f) => !targets.some((r) => r.id === f.id)),
      soldTotal: total, soldCount: targets.length, txId,
      _txFingerprint: fingerprint,
    };
    // 台帳を先に確定させる。挿入できない（取引ID再利用等）場合は
    // 魚を消さずにエラーにする
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: total, kind: 'sell',
      detail, created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    await store.markSold(user.id, targets.map((r) => r.id));
    await questProgress(user.id, { sellCoins: total }).catch(() => {});
    return { status: 200, data: publicTxResult(result) };
  });
}

// 購入：価格はサーバーカタログで決める。販売島・必要レベル・残高を
// サーバーで検証する（ctx は入室中プレイヤーの現在島とレベル）。
async function walletBuy(store, user, body, ctx) {
  const txId = validTxId(body.txId) || ('buy:' + crypto.randomBytes(8).toString('hex'));
  return withWalletLock(user.id, async () => {
    const kind = body.kind;
    const itemId = typeof body.itemId === 'string' ? body.itemId : '';
    const catalog = kind === 'rod' ? RODS : kind === 'boat' ? BOATS
      : kind === 'bait' ? BAITS : null;
    const item = catalog ? catalog[itemId] : null;
    const packs = kind === 'bait'
      ? Math.max(1, Math.min(20, Math.floor(Number(body.packs) || 1))) : 1;
    // ルミ版の餌は20個パック価格（price がそのままパック価格）。
    // コイン版は1個価格×5個単位のまま
    const price = item
      ? (kind === 'bait'
        ? (LUMI_MODE ? item.price * packs : item.price * 5 * packs)
        : item.price)
      : 0;
    const detail = item
      ? (kind === 'bait' ? `${item.name}×${packs * BAIT_PACK_SIZE}` : item.name) : '';
    const fingerprint = `buy:${kind}:${itemId}:${packs}`;
    const replay = await txReplay(store, txId, user.id, {
      kind: 'buy', fingerprint,
      legacyMatch: (tx) => !!item && tx.detail === detail && tx.delta === -price,
    });
    if (replay && replay.dup) return { status: 200, data: replay.dup };
    if (replay) return txConflict();
    if (!item || item.price <= 0) {
      return { status: 400, data: { ok: false, error: '買えない商品だよ' } };
    }
    if (LUMI_MODE && kind === 'boat') {
      return { status: 400, data: { ok: false, error: 'ルミ版では船は売っていないよ' } };
    }
    // 販売島チェック：今いる島の品揃えに無い商品は買えない
    const shopKey = kind === 'rod' ? 'rods' : kind === 'boat' ? 'boats' : 'baits';
    const here = ctx && ctx.islandId ? islandById(ctx.islandId) : null;
    if (!here || !here.shop || !here.shop[shopKey].includes(itemId)) {
      const soldAt = soldAtIslands(kind, itemId).map((i) => i.name).join('・');
      return {
        status: 409,
        data: {
          ok: false,
          error: soldAt ? `${item.name}は${soldAt}で買えるよ` : `${item.name}はここでは買えないよ`,
        },
      };
    }
    // 未解放島のショップは使えない（上陸できていても購入不可）。
    // 判定取得に失敗したら未解放扱いにせず「確認中」で拒否する
    if (here.unlock && ctx && ctx.userId) {
      // walletBuy は withWalletLock 保持中。getUnlockState が同じ
      // ユーザーの財布ロックを再取得すると自己デッドロックで購入が
      // 永久に返らなくなるため、保持中であることを伝える
      const state = await getUnlockState(ctx.userId, ctx.level,
        { walletLockHeld: true }).catch(() => null);
      const entry = state && state.islands[here.id];
      if (!entry || !entry.unlocked) {
        return {
          status: 409,
          data: islandLockedData(here, { entry: entry || null, pending: !state }),
        };
      }
    }
    // 必要レベルチェック
    const level = ctx ? validLevel(ctx.level) : 1;
    if (item.level && level < item.level) {
      return {
        status: 409,
        data: { ok: false, error: `${item.name}はLv${item.level}で解放されるよ` },
      };
    }
    const before = await walletView(store, user);
    if (before.balance < price) {
      return {
        status: 400,
        data: {
          ok: false, error: `${CURRENCY_NAME}が足りないよ`,
          balance: before.balance, price,
        },
      };
    }
    const result = {
      ...before, balance: before.balance - price,
      pendingDelta: before.pendingDelta - price,
      spent: price, txId, _txFingerprint: fingerprint,
    };
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: -price, kind: 'buy',
      detail, created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    return { status: 200, data: publicTxResult(result) };
  });
}

// 旧Webコイン＋旧バッグの移行は終了した。申告値（legacyCoins /
// legacyBag）は互換のため受け取るだけで、入金・バッグ追加には使わない
// （申告するだけでコインや売れる魚が増える穴を閉じるため）。
// 移行済みプレイヤーの残高・バッグには触れず、新規参加者は従来通り
// Discordコイン側の初期残高（1000）から始まる。ここでは初回に
// migrated_at を立てて財布ビューを返すだけにする。
async function walletInit(store, user, body) {
  return withWalletLock(user.id, async () => {
    const w = await store.getWallet(user);
    if (w.migrated_at) {
      const view = await walletView(store, user);
      return { status: 200, data: { ...view, migratedAlready: true } };
    }
    await store.setMigrated(user.id, Date.now());
    const view = await walletView(store, user);
    return {
      status: 200,
      data: { ...view, migratedCoins: 0, migratedFish: 0 },
    };
  });
}

// ================= クエスト・鑑定・贈り物・保存ロック =================
// クエストと贈り物（受け取り箱）はサーバー保存（Turso / テスト用メモリ）。
// 報酬コインは売却と同じ台帳経由でDiscordコインへ同期される。
const QUEST_MAX_ACTIVE = 3;
const memoryFeatureStore = { quests: new PrefixedMap(), gifts: new PrefixedMap() };
let featureTablesReady = null;
function ensureFeatureTables(cfg) {
  if (!featureTablesReady) {
    featureTablesReady = (async () => {
      await ensureWalletTables(cfg);
      await ensureAccountsTable(cfg);
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_quests (
           id TEXT PRIMARY KEY, discord_id TEXT, quest_json TEXT,
           status TEXT, created_at INTEGER, updated_at INTEGER
         )`, []);
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_gifts (
           id TEXT PRIMARY KEY, from_id TEXT, from_name TEXT,
           to_id TEXT, to_name TEXT, message TEXT, fish_json TEXT,
           price INTEGER, created_at INTEGER, claimed_at INTEGER
         )`, []);
    })().catch((err) => { featureTablesReady = null; throw err; });
  }
  return featureTablesReady;
}
function featureStore(cfg) {
  const kind = walletStoreKind(cfg);
  if (!kind) return null;
  if (kind === 'memory') {
    return {
      async listQuests(uid) {
        return [...memoryFeatureStore.quests.values()]
          .filter((q) => q.discord_id === uid && q.status === 'active')
          .sort((a, b) => a.created_at - b.created_at)
          .map((q) => ({ ...q }));
      },
      async addQuest(q) { memoryFeatureStore.quests.set(q.id, { ...q }); },
      async countClaimedQuests(uid) {
        return [...memoryFeatureStore.quests.values()]
          .filter((q) => q.discord_id === uid && q.status === 'claimed').length;
      },
      async updateQuest(q) {
        const cur = memoryFeatureStore.quests.get(q.id);
        if (cur) Object.assign(cur, q, { updated_at: Date.now() });
      },
      async listGifts(uid) {
        return [...memoryFeatureStore.gifts.values()]
          .filter((g) => g.to_id === uid && !g.claimed_at)
          .sort((a, b) => a.created_at - b.created_at)
          .map((g) => ({ ...g, fish: JSON.parse(g.fish_json) }));
      },
      async addGift(g) { memoryFeatureStore.gifts.set(g.id, { ...g }); },
      async claimGift(id, uid) {
        const g = memoryFeatureStore.gifts.get(id);
        if (!g || g.to_id !== uid || g.claimed_at) return null;
        g.claimed_at = Date.now();
        return { ...g, fish: JSON.parse(g.fish_json) };
      },
      async searchAccounts(query, excludeId) {
        const out = new Map();
        for (const w of memoryWalletStore.wallets.values()) {
          if (w.discord_id !== excludeId && w.name
              && w.name.toLowerCase().includes(query.toLowerCase())) {
            out.set(w.discord_id, { id: w.discord_id, name: w.name });
          }
        }
        for (const [id, rec] of memoryAccountSaves) {
          if (id !== excludeId && rec.name
              && rec.name.toLowerCase().includes(query.toLowerCase())) {
            out.set(id, { id, name: rec.name });
          }
        }
        return [...out.values()].slice(0, 10);
      },
      async accountName(id) {
        const w = memoryWalletStore.wallets.get(id);
        if (w && w.name) return w.name;
        const rec = memoryAccountSaves.get(id);
        return rec && rec.name ? rec.name : null;
      },
    };
  }
  const exec = async (sql, args) => {
    await ensureFeatureTables(cfg);
    return tursoExec(cfg, sql, args);
  };
  return {
    async listQuests(uid) {
      const out = await exec(
        `SELECT quest_json FROM fishing_quests
         WHERE discord_id = ? AND status = 'active' ORDER BY created_at ASC`,
        [uid]);
      return out.rows.map((r) => { try { return JSON.parse(r[0]); } catch (_) { return null; } })
        .filter(Boolean);
    },
    async addQuest(q) {
      await exec(
        `INSERT INTO fishing_quests (id, discord_id, quest_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [q.id, q.discord_id, JSON.stringify(q), q.status, q.created_at, q.created_at]);
    },
    async countClaimedQuests(uid) {
      const out = await exec(
        `SELECT COUNT(*) FROM fishing_quests
         WHERE discord_id = ? AND status = 'claimed'`, [uid]);
      return Number(out.rows[0] && out.rows[0][0]) || 0;
    },
    async updateQuest(q) {
      await exec(
        `UPDATE fishing_quests SET quest_json = ?, status = ?, updated_at = ?
         WHERE id = ? AND discord_id = ?`,
        [JSON.stringify(q), q.status, Date.now(), q.id, q.discord_id]);
    },
    async listGifts(uid) {
      const out = await exec(
        `SELECT id, from_id, from_name, to_id, to_name, message, fish_json, price, created_at
         FROM fishing_gifts WHERE to_id = ? AND claimed_at IS NULL
         ORDER BY created_at ASC`, [uid]);
      return out.rows.map((r) => {
        let fish = {};
        try { fish = JSON.parse(r[6]); } catch (_) { fish = {}; }
        return {
          id: r[0], from_id: r[1], from_name: r[2], to_id: r[3],
          to_name: r[4], message: r[5], fish, fish_json: r[6],
          price: r[7], created_at: r[8], claimed_at: null,
        };
      });
    },
    async addGift(g) {
      await exec(
        `INSERT INTO fishing_gifts
           (id, from_id, from_name, to_id, to_name, message, fish_json, price, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [g.id, g.from_id, g.from_name, g.to_id, g.to_name, g.message,
         g.fish_json, g.price, g.created_at]);
    },
    async claimGift(id, uid) {
      const gifts = await this.listGifts(uid);
      const g = gifts.find((x) => x.id === id);
      if (!g) return null;
      await exec(
        `UPDATE fishing_gifts SET claimed_at = ?
         WHERE id = ? AND to_id = ? AND claimed_at IS NULL`,
        [Date.now(), id, uid]);
      return g;
    },
    async searchAccounts(query, excludeId) {
      const like = '%' + query.replace(/[%_]/g, '') + '%';
      const out = await exec(
        `SELECT discord_id, name FROM fishing_accounts
         WHERE name LIKE ? AND discord_id != ? LIMIT 10`, [like, excludeId]);
      const map = new Map(out.rows.map((r) => [r[0], { id: r[0], name: r[1] }]));
      const wout = await exec(
        `SELECT discord_id, name FROM fishing_wallets
         WHERE name LIKE ? AND discord_id != ? LIMIT 10`, [like, excludeId]);
      for (const r of wout.rows) {
        if (!map.has(r[0]) && r[1]) map.set(r[0], { id: r[0], name: r[1] });
      }
      return [...map.values()].slice(0, 10);
    },
    async accountName(id) {
      const out = await exec(
        'SELECT name FROM fishing_accounts WHERE discord_id = ?', [id]);
      if (out.rows[0] && out.rows[0][0]) return out.rows[0][0];
      const wout = await exec(
        'SELECT name FROM fishing_wallets WHERE discord_id = ?', [id]);
      return wout.rows[0] && wout.rows[0][0] ? wout.rows[0][0] : null;
    },
  };
}
function publicQuest(q) {
  return {
    id: q.id, type: q.type, title: q.title, desc: q.desc,
    giver: q.giver, islandId: q.island_id, need: q.need,
    progress: Math.min(q.progress, q.need),
    rewardCoins: q.reward_coins, rewardXp: q.reward_xp,
    done: q.progress >= q.need,
  };
}
// 島・レベルに応じたクエスト生成（受注時にサーバーが決める）
const QUEST_PHRASES = {
  fish: ['%sで%sを%d匹釣ってきてほしい', '%sの%sが食べたいんだ。%d匹お願いできる？',
    '%sで釣れる%sを%d匹、頼めないかな'],
  rarity: ['レア以上の魚を%d匹釣ってきてほしい', 'いい魚が見たいんだ。レア以上を%d匹頼むよ',
    'レア以上を%d匹釣れたら、腕前を認めるよ'],
  sell: LUMI_MODE
    ? ['魚を売って合計%dルミ稼いでほしい', '商売の勉強だ。魚を売って%dルミ稼いでみて',
      '合計%dルミ分の魚を売ってきてくれ']
    : ['魚を売って合計%dコイン稼いでほしい', '商売の勉強だ。魚を売って%dコイン稼いでみて',
      '合計%dコイン分の魚を売ってきてくれ'],
  count: ['どんな魚でもいいから%d匹釣ってきてほしい', '数で勝負だ。魚を%d匹釣ってきて',
    '魚なら何でもいい。%d匹頼んだよ'],
};
function questDesc(kind, ...args) {
  const list = QUEST_PHRASES[kind];
  let text = list[Math.floor(Math.random() * list.length)];
  for (const a of args) text = text.replace(/%[sd]/, String(a));
  return text;
}
function generateQuest(user, giver, island, level) {
  const isl = island || islandById('home');
  const pool = (isl.fish || []).filter((f) => (RARITY_TIER[f.rarity] ?? 0) <= 3);
  const kinds = ['fish', 'rarity', 'sell', 'count'];
  const type = kinds[Math.floor(Math.random() * kinds.length)];
  const scale = 1 + (isl.requiredLevel || 1) / 6 + level / 25;
  let q;
  if (type === 'fish' && pool.length) {
    const def = pool[Math.floor(Math.random() * pool.length)];
    const need = 2 + Math.floor(Math.random() * 3);
    q = {
      type, target_name: def.name, need,
      title: `${def.name}を${need}匹`,
      desc: questDesc('fish', isl.name, def.name, need),
      reward_coins: LUMI_MODE
        ? Math.round(def.value * need * 0.8) + 5
        : Math.round((def.value * need * 0.8 + 60) * scale),
      reward_xp: Math.round(30 * scale + need * 8),
    };
  } else if (type === 'rarity') {
    const need = 3 + Math.floor(Math.random() * 3);
    q = {
      type, target_tier: 2, need,
      title: `レア以上を${need}匹`,
      desc: questDesc('rarity', need),
      reward_coins: LUMI_MODE ? Math.round(30 * scale) : Math.round(220 * scale),
      reward_xp: Math.round(45 * scale),
    };
  } else if (type === 'sell') {
    const need = LUMI_MODE
      ? Math.round((50 + Math.random() * 75) * scale)
      : Math.round((300 + Math.random() * 500) * scale / 10) * 10;
    q = {
      type, need,
      title: `合計${need}${CURRENCY_NAME}分売る`,
      desc: questDesc('sell', need),
      reward_coins: LUMI_MODE
        ? Math.round(need * 0.25 + 5)
        : Math.round(need * 0.25 + 50),
      reward_xp: Math.round(35 * scale),
    };
  } else {
    const need = 5 + Math.floor(Math.random() * 6);
    q = {
      type: 'count', need,
      title: `魚を${need}匹釣る`,
      desc: questDesc('count', need),
      reward_coins: LUMI_MODE ? Math.round(25 * scale) : Math.round(150 * scale),
      reward_xp: Math.round(40 * scale),
    };
  }
  return {
    id: 'q' + crypto.randomBytes(8).toString('hex'),
    discord_id: user.id, giver: sanitizeText(giver, 24) || '商人',
    island_id: isl.id, progress: 0, status: 'active',
    created_at: Date.now(), ...q,
  };
}
async function questProgress(discordId, ev) {
  if (!discordId) return;
  const fs2 = featureStore(authConfig());
  if (!fs2) return;
  const quests = await fs2.listQuests(discordId);
  for (const q of quests) {
    let add = 0;
    if (ev.fish) {
      if (q.type === 'count') add = 1;
      else if (q.type === 'fish' && ev.fish.name === q.target_name) add = 1;
      else if (q.type === 'rarity'
        && (RARITY_TIER[ev.fish.rarity] ?? 0) >= (q.target_tier ?? 2)) add = 1;
    }
    if (ev.sellCoins && q.type === 'sell') add = ev.sellCoins;
    if (add > 0 && q.progress < q.need) {
      q.progress = Math.min(q.need, q.progress + add);
      await fs2.updateQuest(q);
      if (q.progress >= q.need) {
        for (const p of players.values()) {
          if (p.discordId === discordId) {
            sendTo(p, 'quest_done', { quest: publicQuest(q) });
          }
        }
      }
    }
  }
}
async function questAccept(store, fs2, user, body, ctx) {
  return withWalletLock(user.id, async () => {
    const active = await fs2.listQuests(user.id);
    if (active.length >= QUEST_MAX_ACTIVE) {
      return { status: 409, data: { ok: false, error: `クエストは同時に${QUEST_MAX_ACTIVE}つまでだよ` } };
    }
    const island = ctx && ctx.islandId ? islandById(ctx.islandId) : islandById('home');
    const q = generateQuest(user, body.giver, island, ctx ? ctx.level : 1);
    await fs2.addQuest(q);
    return {
      status: 200,
      data: { ok: true, quest: publicQuest(q), quests: [...active, q].map(publicQuest) },
    };
  });
}
async function questClaim(store, fs2, user, body) {
  return withWalletLock(user.id, async () => {
    const active = await fs2.listQuests(user.id);
    const q = active.find((x) => x.id === body.questId);
    if (!q) return { status: 404, data: { ok: false, error: 'そのクエストはないよ' } };
    if (q.progress < q.need) {
      return { status: 409, data: { ok: false, error: 'まだ達成していないよ', quest: publicQuest(q) } };
    }
    const txId = 'quest:' + q.id;
    const detail = `クエスト「${q.title}」報酬`;
    const fingerprint = 'quest:' + q.id;
    const replay = await txReplay(store, txId, user.id, {
      kind: 'quest', fingerprint,
      legacyMatch: (tx) => tx.detail === detail && tx.delta === q.reward_coins,
    });
    if (replay && replay.conflict) return txConflict();
    const rest = active.filter((x) => x.id !== q.id).map(publicQuest);
    if (replay && (replay.dup || replay.paidNoResult)) {
      // 報酬は支払い済みだがクエスト確定だけ漏れた状態。二重払いせず
      // 確定だけ行って保存済み結果（旧台帳なら現在の財布）を返す
      q.status = 'claimed';
      await fs2.updateQuest(q);
      if (replay.dup) return { status: 200, data: replay.dup };
      const view = await walletView(store, user);
      return {
        status: 200,
        data: {
          ...view, rewardCoins: q.reward_coins, rewardXp: q.reward_xp,
          quest: publicQuest(q), quests: rest,
        },
      };
    }
    const before = await walletView(store, user);
    const result = {
      ...before, balance: before.balance + q.reward_coins,
      pendingDelta: before.pendingDelta + q.reward_coins,
      rewardCoins: q.reward_coins, rewardXp: q.reward_xp,
      quest: publicQuest(q), quests: rest, _txFingerprint: fingerprint,
    };
    // 台帳を先に確定させる。挿入できない場合はクエストを消費しない
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: q.reward_coins,
      kind: 'quest', detail,
      created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    q.status = 'claimed';
    await fs2.updateQuest(q);
    return { status: 200, data: publicTxResult(result) };
  });
}
async function questAbandon(fs2, user, body) {
  return withWalletLock(user.id, async () => {
    const active = await fs2.listQuests(user.id);
    const q = active.find((x) => x.id === body.questId);
    if (!q) return { status: 404, data: { ok: false, error: 'そのクエストはないよ' } };
    q.status = 'abandoned';
    await fs2.updateQuest(q);
    return {
      status: 200,
      data: { ok: true, quests: (await fs2.listQuests(user.id)).map(publicQuest) },
    };
  });
}

// ================= 島解放（第2章の6島） =================
// 解放条件はサーバー記録だけで判定する。セーブ（図鑑・レベル申告）を
// 書き換えても解放できないよう、累計釣果・変異魚・図鑑登録種・島別釣果は
// サーバーが釣り上げを確定した時点で fishing_stats に記録する。
// 既存プレイヤーは初回判定時に、売却済みを含むサーバーバッグ履歴
// （fishing_bag の全行）から統計を初期移行する（バッグ満杯で逃がした魚や
// 記録開始前の釣果の一部は数えられないが、申告値では増やせない）。
// クエスト達成数は fishing_quests の claimed 件数をそのまま使う。
// レベルだけは従来通りセーブ／profile同期の値を補助条件として使う
// （レベル単独では解放できず、必ずミッション系条件が要る）。
const memoryStatsStore = new PrefixedMap(); // discord_id -> stats
let statsTableReady = null;
function ensureStatsTable(cfg) {
  if (!statsTableReady) {
    statsTableReady = (async () => {
      await ensureWalletTables(cfg);
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS fishing_stats (
           discord_id TEXT PRIMARY KEY, stats_json TEXT, updated_at INTEGER
         )`, []);
    })().catch((err) => { statsTableReady = null; throw err; });
  }
  return statsTableReady;
}
function statsStore(cfg) {
  const kind = walletStoreKind(cfg);
  if (!kind) return null;
  if (kind === 'memory') {
    return {
      async get(uid) {
        const st = memoryStatsStore.get(uid);
        return st ? JSON.parse(JSON.stringify(st)) : null;
      },
      async put(uid, stats) {
        memoryStatsStore.set(uid, JSON.parse(JSON.stringify(stats)));
      },
      // 週間ランキング用（開いたときだけ読む）
      async listAll() {
        return [...memoryStatsStore.entries()].map(([id, st]) => ({
          id, stats: JSON.parse(JSON.stringify(st)),
        }));
      },
    };
  }
  const exec = async (sql, args) => {
    await ensureStatsTable(cfg);
    return tursoExec(cfg, sql, args);
  };
  return {
    async get(uid) {
      const out = await exec(
        'SELECT stats_json FROM fishing_stats WHERE discord_id = ?', [uid]);
      const row = out.rows[0];
      if (!row || !row[0]) return null;
      try { return JSON.parse(row[0]); } catch (_) { return null; }
    },
    async put(uid, stats) {
      await exec(
        `INSERT INTO fishing_stats (discord_id, stats_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(discord_id) DO UPDATE SET
           stats_json = excluded.stats_json, updated_at = excluded.updated_at`,
        [uid, JSON.stringify(stats), Date.now()]);
    },
    // 週間ランキング用（開いたときだけ読む。上限500人分）
    async listAll() {
      const out = await exec(
        `SELECT s.discord_id, s.stats_json, w.name FROM fishing_stats s
         LEFT JOIN fishing_wallets w ON w.discord_id = s.discord_id
         LIMIT 500`, []);
      return out.rows.map((r) => {
        let stats = null;
        try { stats = JSON.parse(r[1]); } catch (_) { stats = null; }
        return { id: r[0], stats, name: r[2] || null };
      }).filter((x) => x.stats);
    },
  };
}
// 週間ランキングの週キー（日本時間・月曜始まり。例 2026-12-14）
function weekKeyAt(now = Date.now()) {
  const jst = new Date(now + 9 * 60 * 60 * 1000);
  const dow = (jst.getUTCDay() + 6) % 7; // 月曜=0
  const monday = new Date(Date.UTC(
    jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() - dow));
  return monday.toISOString().slice(0, 10);
}
function emptyWeekly(now = Date.now()) {
  return {
    weekKey: weekKeyAt(now), catches: 0, mutant: 0,
    maxSizeCm: 0, maxSizeName: '', value: 0,
  };
}
function emptyCatchStats() {
  return {
    v: 2, totalCatches: 0, mutantCatches: 0,
    species: {}, islandCatches: {}, seededFromBag: 0,
    // 第4段階: 実績・図鑑報酬・竿熟練度・注文・週間ランキング用。
    // 旧統計（v1）には無い項目で、sanitize時に既定値で補う（互換維持）。
    mutations: {}, maxSizeCm: 0, maxSizeName: '',
    rodCatches: {}, claimedRewards: {}, ordersDone: {},
    weekly: emptyWeekly(), name: '',
  };
}
function sanitizeCatchStats(raw) {
  const st = emptyCatchStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return st;
  const num = (v) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? Math.min(n, 10000000) : 0;
  };
  st.totalCatches = num(raw.totalCatches);
  st.mutantCatches = num(raw.mutantCatches);
  st.seededFromBag = num(raw.seededFromBag);
  if (raw.species && typeof raw.species === 'object' && !Array.isArray(raw.species)) {
    for (const [name, n] of Object.entries(raw.species).slice(0, 1000)) {
      if (name && name.length <= 64 && num(n) > 0) st.species[name] = num(n);
    }
  }
  if (raw.islandCatches && typeof raw.islandCatches === 'object'
      && !Array.isArray(raw.islandCatches)) {
    for (const [id, n] of Object.entries(raw.islandCatches).slice(0, 100)) {
      if (id && id.length <= 40 && num(n) > 0) st.islandCatches[id] = num(n);
    }
  }
  const countMap = (src, maxEntries, maxKeyLen) => {
    const out = {};
    if (!src || typeof src !== 'object' || Array.isArray(src)) return out;
    for (const [k, n] of Object.entries(src).slice(0, maxEntries)) {
      if (k && k.length <= maxKeyLen && num(n) > 0) out[k] = num(n);
    }
    return out;
  };
  st.mutations = countMap(raw.mutations, 64, 32);
  st.rodCatches = countMap(raw.rodCatches, 64, 40);
  st.maxSizeCm = Math.min(100000, num(raw.maxSizeCm));
  st.maxSizeName = typeof raw.maxSizeName === 'string'
    ? raw.maxSizeName.slice(0, 64) : '';
  st.name = typeof raw.name === 'string' ? raw.name.slice(0, 32) : '';
  // 受取済み報酬・注文納品済みは「キー -> 時刻」。二重受取防止の正本
  const atMap = (src, maxEntries) => {
    const out = {};
    if (!src || typeof src !== 'object' || Array.isArray(src)) return out;
    for (const [k, at] of Object.entries(src).slice(0, maxEntries)) {
      const t = Math.floor(Number(at));
      if (k && k.length <= 80 && Number.isFinite(t) && t > 0) out[k] = t;
    }
    return out;
  };
  st.claimedRewards = atMap(raw.claimedRewards, 200);
  st.ordersDone = atMap(raw.ordersDone, 400);
  if (raw.weekly && typeof raw.weekly === 'object'
      && !Array.isArray(raw.weekly)
      && typeof raw.weekly.weekKey === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(raw.weekly.weekKey)) {
    st.weekly = {
      weekKey: raw.weekly.weekKey,
      catches: num(raw.weekly.catches),
      mutant: num(raw.weekly.mutant),
      maxSizeCm: Math.min(100000, num(raw.weekly.maxSizeCm)),
      maxSizeName: typeof raw.weekly.maxSizeName === 'string'
        ? raw.weekly.maxSizeName.slice(0, 64) : '',
      value: Math.min(1000000000, num(raw.weekly.value)),
    };
  }
  return st;
}
// 魚名 -> 島ID（初期移行で島別釣果を推定する。深海と重なる魚名は
// 組み込み島を優先する）
function fishIslandIdByName() {
  const map = new Map();
  for (const isl of ISLANDS) {
    for (const f of isl.fish.concat(isl.pondFish || [])) {
      if (!map.has(f.name)) map.set(f.name, isl.id);
    }
  }
  for (const f of ABYSS_FISH) {
    if (!map.has(f.name)) map.set(f.name, ABYSS_ISLAND.id);
  }
  return map;
}
// 統計の取得（無ければバッグ履歴から初期移行して保存）。
// 呼び出し側で withWalletLock を保持していること（初期移行と釣果記録の
// 二重計上を防ぐため）。
async function ensureCatchStatsLocked(cfg, uid) {
  const store = statsStore(cfg);
  if (!store) return emptyCatchStats();
  const existing = await store.get(uid);
  if (existing) return sanitizeCatchStats(existing);
  const st = emptyCatchStats();
  const wallet = walletStore(cfg);
  if (wallet && wallet.listBagHistory) {
    // 履歴取得に失敗したら空統計で初期移行して保存しない
    // （解放済みの人が未解放判定になる事故を防ぐ。呼び出し側で
    // 「判定保留」として扱う）
    const rows = await wallet.listBagHistory(uid);
    const byName = fishIslandIdByName();
    for (const rec of rows) {
      const f = rec.fish || {};
      if (!f.name || !byName.has(f.name)) continue;
      st.totalCatches += 1;
      // 二重変異でも変異魚は1匹として数える
      const muts = fishMutationEntries(f);
      if (muts.length) st.mutantCatches += 1;
      for (const m of muts) st.mutations[m[0]] = (st.mutations[m[0]] || 0) + 1;
      if (Number(f.size) > st.maxSizeCm) {
        st.maxSizeCm = Math.floor(Number(f.size)) || 0;
        st.maxSizeName = f.name;
      }
      st.species[f.name] = (st.species[f.name] || 0) + 1;
      const islId = byName.get(f.name);
      st.islandCatches[islId] = (st.islandCatches[islId] || 0) + 1;
    }
    st.seededFromBag = st.totalCatches;
  }
  await store.put(uid, st).catch(() => {});
  return st;
}
// 釣り上げ確定時の統計記録（withWalletLock 保持中に呼ぶ）。
// opts: {rodId, name, auto}。竿熟練度と週間ランキングは手動釣りのみ
// 数える（オート放置で熟練・順位を稼げない）。累計・図鑑・解放判定は
// 従来通りオートも数える。
async function recordCatchStatsLocked(cfg, uid, fish, islandId, opts = {}) {
  const store = statsStore(cfg);
  if (!store || !uid || !fish || !fish.name) return null;
  const st = await ensureCatchStatsLocked(cfg, uid);
  st.totalCatches += 1;
  // 二重変異でも変異魚は1匹として数える
  const muts = fishMutationEntries(fish);
  if (muts.length) st.mutantCatches += 1;
  for (const m of muts) st.mutations[m[0]] = (st.mutations[m[0]] || 0) + 1;
  const size = Math.floor(Number(fish.size)) || 0;
  if (size > st.maxSizeCm) { st.maxSizeCm = size; st.maxSizeName = fish.name; }
  // 巨大魚は図鑑対象外（分母・コンプ報酬と整合させるため種数に入れない）
  if (!fish.giant) st.species[fish.name] = (st.species[fish.name] || 0) + 1;
  if (islandId) st.islandCatches[islandId] = (st.islandCatches[islandId] || 0) + 1;
  if (opts.name) st.name = String(opts.name).slice(0, 32);
  if (!opts.auto) {
    if (opts.rodId && RODS[opts.rodId]) {
      st.rodCatches[opts.rodId] = (st.rodCatches[opts.rodId] || 0) + 1;
    }
    if (!st.weekly || st.weekly.weekKey !== weekKeyAt()) st.weekly = emptyWeekly();
    st.weekly.catches += 1;
    if (muts.length) st.weekly.mutant += 1;
    if (size > st.weekly.maxSizeCm) {
      st.weekly.maxSizeCm = size;
      st.weekly.maxSizeName = fish.name;
    }
    st.weekly.value += Math.max(0, Math.floor(Number(fish.price)) || 0);
  }
  await store.put(uid, st).catch(() => {});
  return st;
}
// ================= 第4段階: 実績・図鑑報酬・注文・熟練度・週間 =================
// 判定はすべてサーバー釣果統計（fishing_stats）で行い、クライアント
// 申告（図鑑セーブ等）では報酬を受け取れない。報酬は台帳経由で
// Discordコインへ同期され、受取済みは統計に記録して二重受取を防ぐ。
// 報酬総額の目安: 島コンプ全17件で約9万、図鑑節目約4.9万、実績約6.2万
// ＝全部で約20万コインの一回限り（天空島期待値約2,463/匹の約81匹分を
// 全進行に分散）。稼ぎ速度を押し上げる継続報酬にはしていない。
function hashStr(s) {
  let h = 2166136261 >>> 0;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h = ((h ^ str.charCodeAt(i)) * 16777619) >>> 0;
  }
  h ^= h >> 13; h = (h * 2246822519) >>> 0; h ^= h >> 15;
  return h >>> 0;
}
// 島プールの期待値（Luck0・サイズ平均・二重変異込み実効倍率約1.4198）
function poolExpectedValue(pool) {
  let tw = 0, sum = 0;
  for (const f of pool || []) {
    tw += f.weight;
    sum += LUMI_MODE
      ? f.weight * lumiFishPriceEV(f)
      : f.weight * f.value * (f.maxCm > f.minCm ? 1.15 : 0.7);
  }
  if (!(tw > 0)) return 0;
  return LUMI_MODE ? sum / tw : sum / tw * 1.4198;
}
const ACHIEVEMENTS = LUMI_MODE ? [
  // ルミ版実績（合計3,370ルミの一回限り）
  ...[[10, 10], [50, 30], [100, 60], [300, 160], [1000, 400], [3000, 1000]]
    .map(([need, coins]) => ({
      metric: 'totalCatches', need, coins, icon: '🎣', label: `累計${need}匹`,
    })),
  ...[[1, 10], [10, 40], [50, 120], [200, 400]]
    .map(([need, coins]) => ({
      metric: 'mutantCatches', need, coins, icon: '✨', label: `変異魚${need}匹`,
    })),
  ...[[5, 40], [10, 100], [15, 240], [21, 600]]
    .map(([need, coins]) => ({
      metric: 'mutantSpecies', need, coins, icon: '🌈', label: `変異${need}種`,
    })),
  ...[[50, 10], [100, 30], [200, 120]]
    .map(([need, coins]) => ({
      metric: 'maxSizeCm', need, coins, icon: '📏', label: `最大${need}cm`,
    })),
] : [
  // [metric, need, coins, icon, label]
  ...[[10, 100], [50, 300], [100, 800], [300, 2000], [1000, 6000], [3000, 15000]]
    .map(([need, coins]) => ({
      metric: 'totalCatches', need, coins, icon: '🎣', label: `累計${need}匹`,
    })),
  ...[[1, 100], [10, 500], [50, 2000], [200, 8000]]
    .map(([need, coins]) => ({
      metric: 'mutantCatches', need, coins, icon: '✨', label: `変異魚${need}匹`,
    })),
  ...[[5, 500], [10, 1500], [15, 4000], [21, 10000]]
    .map(([need, coins]) => ({
      metric: 'mutantSpecies', need, coins, icon: '🌈', label: `変異${need}種`,
    })),
  ...[[50, 200], [100, 600], [200, 2000], [400, 6000]]
    .map(([need, coins]) => ({
      metric: 'maxSizeCm', need, coins, icon: '📏', label: `最大${need}cm`,
    })),
];
function achievementCurrent(st, metric) {
  if (metric === 'mutantSpecies') return Object.keys(st.mutations || {}).length;
  return Math.max(0, Math.floor(Number(st[metric])) || 0);
}
// 受け取れる報酬の一覧（図鑑コンプ・節目・実績）。current/needつき
function rewardDefs(st) {
  const defs = [];
  const dexPools = ISLANDS.map((isl) => ({
    id: isl.id, name: isl.name, icon: isl.icon,
    requiredLevel: isl.requiredLevel || 1,
    pool: isl.fish.concat(isl.pondFish || []),
    seaPool: isl.fish,
  }));
  if (!LUMI_MODE) dexPools.push({
    id: ABYSS_ISLAND.id, name: ABYSS_ISLAND.name, icon: ABYSS_ISLAND.icon,
    requiredLevel: ABYSS_ISLAND.requiredLevel,
    pool: ABYSS_FISH, seaPool: ABYSS_FISH,
  });
  let totalSpecies = 0;
  for (const d of dexPools) {
    const names = [...new Set(d.pool.map((f) => f.name))];
    totalSpecies += names.length;
    const found = names.filter((n) => (st.species || {})[n] > 0).length;
    // 島コンプ報酬はその島の期待値の約5匹分（一回限り）。
    // ルミ版は期待値約3.8ルミ/匹なので約19ルミ
    const coins = LUMI_MODE
      ? Math.max(10, Math.round(poolExpectedValue(d.seaPool) * 5))
      : Math.max(100, Math.round(poolExpectedValue(d.seaPool) * 5 / 10) * 10);
    defs.push({
      id: `dex:${d.id}`, kind: 'dex', icon: d.icon,
      label: `${d.name}の図鑑コンプリート`,
      current: found, need: names.length,
      coins, xp: 50 + d.requiredLevel * 5,
    });
  }
  const dexFound = Object.keys(st.species || {}).length;
  for (const [need, coins] of (LUMI_MODE
    ? [[10, 50], [20, 150]]
    : [[25, 500], [50, 1000], [100, 2500], [150, 5000], [200, 10000]])) {
    if (need >= totalSpecies) continue;
    defs.push({
      id: `dexmilestone:${need}`, kind: 'dexmilestone', icon: '📖',
      label: `図鑑${need}種登録`, current: dexFound, need,
      coins, xp: Math.round(coins / 20) + 20,
    });
  }
  defs.push({
    id: 'dex:all', kind: 'dex', icon: '👑',
    label: '全図鑑コンプリート', current: dexFound, need: totalSpecies,
    coins: LUMI_MODE ? 400 : 30000, xp: LUMI_MODE ? 200 : 500,
  });
  for (const a of ACHIEVEMENTS) {
    defs.push({
      id: `ach:${a.metric}:${a.need}`, kind: 'achievement', icon: a.icon,
      label: a.label, current: achievementCurrent(st, a.metric),
      need: a.need, coins: a.coins, xp: Math.round(a.coins / 20) + 20,
    });
  }
  return defs.map((d) => ({
    ...d,
    done: d.current >= d.need,
    claimed: !!(st.claimedRewards || {})[d.id],
  }));
}
// 竿の熟練度: その竿で手動で釣った累計で上がる（最大Lv5）。
// 1レベルごとにLuck+2・Lure+2・粘り+2（上限+10ずつ。Luck+10でも
// 期待値は約+5〜10%で、Lv5には同じ竿で600匹必要）。
const MASTERY_THRESHOLDS = [0, 30, 80, 180, 350, 600];
function rodMastery(count) {
  const n = Math.max(0, Math.floor(Number(count)) || 0);
  let level = 0;
  for (let i = 0; i < MASTERY_THRESHOLDS.length; i++) {
    if (n >= MASTERY_THRESHOLDS[i]) level = i;
  }
  const next = level + 1 < MASTERY_THRESHOLDS.length
    ? MASTERY_THRESHOLDS[level + 1] : null;
  return {
    level, count: n, next,
    luck: level * 2, lure: level * 2, resilience: level * 2,
  };
}
// 注文掲示板: 日本時間の日付で決まる3件（全員同じ）。特定魚1匹を
// 納品すると売却額の1.35倍（上限 基本価格×2.2+200）＋XP。
// 対象は基本価格1,200以下・レジェンダリー以下に限るので、
// 売却との差額は1件あたり最大でも約500コイン程度・1日3件まで。
function jstDateKey(now = Date.now()) {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function dailyOrders(now = Date.now()) {
  const date = jstDateKey(now);
  const seen = new Set();
  const eligible = [];
  for (const f of allFishDefs()) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    if (f.model === 'boot') continue;
    if ((RARITY_TIER[f.rarity] ?? 0) > 4) continue;
    if (f.value > 1200) continue;
    eligible.push(f);
  }
  const bands = LUMI_MODE ? [
    { min: 0, max: 4, label: '手軽な注文' },
    { min: 4, max: 9, label: 'こだわり注文' },
    { min: 9, max: 1201, label: '高級注文' },
  ] : [
    { min: 0, max: 100, label: '手軽な注文' },
    { min: 100, max: 400, label: 'こだわり注文' },
    { min: 400, max: 1201, label: '高級注文' },
  ];
  const used = new Set();
  return bands.map((band, i) => {
    const pool = eligible
      .filter((f) => f.value >= band.min && f.value < band.max && !used.has(f.name))
      .sort((a, b) => a.value - b.value || (a.name < b.name ? -1 : 1));
    if (!pool.length) return null;
    const def = pool[hashStr(`${date}:${i}`) % pool.length];
    used.add(def.name);
    return {
      id: `${date}:${i}`, date, index: i, label: band.label,
      fishName: def.name, rarity: def.rarity, value: def.value,
      xp: LUMI_MODE ? 10 + def.value * 2
        : Math.min(80, 20 + Math.round(def.value / 20)),
    };
  }).filter(Boolean);
}
function orderReward(price, value) {
  const p = Math.max(0, Math.floor(Number(price)) || 0);
  const cap = Math.round((Number(value) || 0) * 2.2) + (LUMI_MODE ? 8 : 200);
  return Math.max(p, Math.min(Math.round(p * 1.35), cap));
}
// 進捗ビュー（純粋組み立て。ランキングは別途付ける）
function buildProgress(st, user) {
  const rewards = rewardDefs(st);
  const weekly = (st.weekly && st.weekly.weekKey === weekKeyAt())
    ? st.weekly : emptyWeekly();
  const orders = dailyOrders().map((o) => ({
    ...o, done: !!(st.ordersDone || {})[o.id],
  }));
  const rodMasteryMap = {};
  for (const rodId of Object.keys(RODS)) {
    rodMasteryMap[rodId] = rodMastery((st.rodCatches || {})[rodId] || 0);
  }
  return {
    ok: true,
    name: (user && user.name) || st.name || '',
    stats: {
      totalCatches: st.totalCatches, mutantCatches: st.mutantCatches,
      dexSpecies: Object.keys(st.species || {}).length,
      mutantSpecies: Object.keys(st.mutations || {}).length,
      maxSizeCm: st.maxSizeCm, maxSizeName: st.maxSizeName,
    },
    rewards,
    claimable: rewards.filter((r) => r.done && !r.claimed).length,
    rodMastery: rodMasteryMap,
    orders,
    weekly: { ...weekly },
    tide: tideAt(),
  };
}
async function weeklyRanking(cfg) {
  const store = statsStore(cfg);
  if (!store || !store.listAll) return null;
  const rows = await store.listAll().catch(() => []);
  const wk = weekKeyAt();
  const entries = rows.map((r) => {
    const st = sanitizeCatchStats(r.stats);
    const w = st.weekly;
    if (!w || w.weekKey !== wk || w.catches <= 0) return null;
    return {
      name: r.name || st.name || '釣り人',
      catches: w.catches, mutant: w.mutant,
      maxSizeCm: w.maxSizeCm, maxSizeName: w.maxSizeName,
      value: w.value,
    };
  }).filter(Boolean);
  const top = (key) => [...entries]
    .sort((a, b) => b[key] - a[key] || b.catches - a.catches)
    .slice(0, 10);
  return {
    weekKey: wk, participants: entries.length,
    catches: top('catches'), maxSize: top('maxSizeCm'), value: top('value'),
  };
}
async function progressView(cfg, user, withRanking) {
  const st = await withWalletLock(user.id, async () => {
    const s = await ensureCatchStatsLocked(cfg, user.id);
    if (user.name && s.name !== user.name) {
      s.name = String(user.name).slice(0, 32);
      const store = statsStore(cfg);
      if (store) await store.put(user.id, s).catch(() => {});
    }
    return s;
  });
  const view = buildProgress(st, user);
  if (withRanking) view.ranking = await weeklyRanking(cfg).catch(() => null);
  return view;
}
// 報酬受取（図鑑コンプ・節目・実績）。台帳ID固定で二重払い防止
async function progressClaim(store, cfg, user, body) {
  const rewardId = typeof body.rewardId === 'string' ? body.rewardId : '';
  return withWalletLock(user.id, async () => {
    const st = await ensureCatchStatsLocked(cfg, user.id);
    const def = rewardDefs(st).find((r) => r.id === rewardId);
    if (!def) return { status: 404, data: { ok: false, error: 'その報酬はないよ' } };
    const txId = `reward:${user.id}:${def.id}`;
    const fingerprint = `reward:${def.id}`;
    const replay = await txReplay(store, txId, user.id, {
      kind: 'reward', fingerprint, legacyMatch: () => false,
    });
    if (replay && replay.conflict) return txConflict();
    if (replay && replay.dup) {
      if (!st.claimedRewards[def.id]) {
        st.claimedRewards[def.id] = Date.now();
        const sStore = statsStore(cfg);
        if (sStore) await sStore.put(user.id, st).catch(() => {});
      }
      return { status: 200, data: replay.dup };
    }
    if (def.claimed) {
      return { status: 409, data: { ok: false, error: 'もう受け取っているよ' } };
    }
    if (!def.done) {
      return {
        status: 409,
        data: {
          ok: false,
          error: `まだ達成していないよ（${def.current}/${def.need}）`,
          reward: def,
        },
      };
    }
    st.claimedRewards[def.id] = Date.now();
    const before = await walletView(store, user);
    const result = {
      ...before, balance: before.balance + def.coins,
      pendingDelta: before.pendingDelta + def.coins,
      rewardCoins: def.coins, rewardXp: def.xp, reward: def,
      progress: buildProgress(st, user),
      _txFingerprint: fingerprint,
    };
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: def.coins,
      kind: 'reward', detail: `報酬「${def.label}」`,
      created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    const sStore = statsStore(cfg);
    if (sStore) await sStore.put(user.id, st).catch(() => {});
    return { status: 200, data: publicTxResult(result) };
  });
}
// 注文納品: バッグの対象魚（保存中を除く一番安い1匹）をサーバーが選ぶ
async function orderDeliver(store, cfg, user, body) {
  const orderId = typeof body.orderId === 'string' ? body.orderId : '';
  return withWalletLock(user.id, async () => {
    const order = dailyOrders().find((o) => o.id === orderId);
    if (!order) {
      return { status: 404, data: { ok: false, error: 'その注文はもう終わっているよ（掲示板を更新してね）' } };
    }
    const st = await ensureCatchStatsLocked(cfg, user.id);
    const txId = `order:${user.id}:${order.id}`;
    const fingerprint = `order:${order.id}:${order.fishName}`;
    const replay = await txReplay(store, txId, user.id, {
      kind: 'order', fingerprint, legacyMatch: () => false,
    });
    if (replay && replay.conflict) return txConflict();
    if (replay && replay.dup) {
      if (!st.ordersDone[order.id]) {
        st.ordersDone[order.id] = Date.now();
        const sStore = statsStore(cfg);
        if (sStore) await sStore.put(user.id, st).catch(() => {});
      }
      return { status: 200, data: replay.dup };
    }
    if (st.ordersDone[order.id]) {
      return { status: 409, data: { ok: false, error: '今日のこの注文はもう納品済みだよ' } };
    }
    const bag = await store.listBag(user.id);
    const targets = bag
      .filter((r) => r.fish && r.fish.name === order.fishName && !r.fish.locked)
      .sort((a, b) => a.price - b.price);
    if (!targets.length) {
      const lockedOnly = bag.some((r) => r.fish
        && r.fish.name === order.fishName && r.fish.locked);
      return {
        status: 409,
        data: {
          ok: false,
          error: lockedOnly
            ? `${order.fishName}は保存中だよ（🔒を外してね）`
            : `${order.fishName}をバッグに持っていないよ`,
        },
      };
    }
    const target = targets[0];
    const reward = orderReward(target.price, order.value);
    st.ordersDone[order.id] = Date.now();
    const before = await walletView(store, user);
    const result = {
      ...before, balance: before.balance + reward,
      pendingDelta: before.pendingDelta + reward,
      bag: before.bag.filter((f) => f.id !== target.id),
      rewardCoins: reward, rewardXp: order.xp,
      order: { ...order, done: true },
      deliveredPrice: target.price,
      progress: buildProgress(st, user),
      _txFingerprint: fingerprint,
    };
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: reward,
      kind: 'order', detail: `注文納品「${order.fishName}」`,
      created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    await store.markSold(user.id, [target.id]);
    const sStore = statsStore(cfg);
    if (sStore) await sStore.put(user.id, st).catch(() => {});
    return { status: 200, data: publicTxResult(result) };
  });
}
function unlockConditionLabel(cond) {
  const isl = cond.islandId ? islandById(cond.islandId) : null;
  const islName = isl ? isl.name : 'その島';
  switch (cond.type) {
    case 'level': return `Lv${cond.need}以上`;
    case 'quests': return `クエストを${cond.need}回達成`;
    case 'totalCatches': return `累計${cond.need}匹釣る`;
    case 'dexSpecies': return `図鑑に${cond.need}種登録`;
    case 'mutantCatches': return `変異魚を${cond.need}匹釣る`;
    case 'islandCatches': return `${islName}で${cond.need}匹釣る`;
    case 'islandDex': return `${islName}の図鑑を${cond.need}種登録`;
    default: return '条件を満たす';
  }
}
function unlockConditionCurrent(cond, ctx) {
  const st = ctx.stats || emptyCatchStats();
  switch (cond.type) {
    case 'level': return ctx.level || 1;
    case 'quests': return ctx.questClaimed || 0;
    case 'totalCatches': return st.totalCatches || 0;
    case 'dexSpecies': return Object.keys(st.species || {}).length;
    case 'mutantCatches': return st.mutantCatches || 0;
    case 'islandCatches': return (st.islandCatches || {})[cond.islandId] || 0;
    case 'islandDex': {
      const isl = islandById(cond.islandId);
      if (!isl) return 0;
      const names = new Set((isl.fish || []).concat(isl.pondFish || [])
        .map((f) => f.name));
      return [...names].filter((n) => (st.species || {})[n] > 0).length;
    }
    default: return 0;
  }
}
// 島の解放進捗（純粋関数）。unlock 定義が無い島は常に解放済み
function islandUnlockProgress(island, ctx) {
  const conds = (island && Array.isArray(island.unlock)) ? island.unlock : [];
  const conditions = conds.map((cond) => {
    const current = unlockConditionCurrent(cond, ctx || {});
    return {
      type: cond.type, islandId: cond.islandId || null,
      need: cond.need, current,
      label: unlockConditionLabel(cond),
      done: current >= cond.need,
    };
  });
  return { unlocked: conditions.every((c) => c.done), conditions };
}
function unlockSummaryText(island, progress) {
  const conds = progress && progress.conditions && progress.conditions.length
    ? progress.conditions
    : ((island && island.unlock) || []).map((cond) => ({
      label: unlockConditionLabel(cond), current: null, need: cond.need, done: false,
    }));
  return conds.map((c) => (c.current === null || c.current === undefined
    ? c.label
    : `${c.done ? '✅' : '⬜'} ${c.label}（${c.current}/${c.need}）`)).join('・');
}
// ユーザーの全島解放状態をサーバー記録から判定する。
// ゲスト（認証未設定の開発環境）だけ全島解放扱い。管理者も通常通り
// 解放が必要（管理者だけ釣れてしまうと解放制の確認ができないため）。
// DB取得に失敗したら例外を投げる。空統計・0回として判定すると
// 解放済みの人が未解放扱いになるため、呼び出し側で前回状態の維持
// または「判定保留」として扱うこと。
// opts.walletLockHeld: 呼び出し側が既に同一ユーザーの withWalletLock を
// 保持している場合に true。統計取得でロックを再取得すると自己
// デッドロックになるため、その場合はロックなしで直接読む
// （保持中のロックが排他を担保している）。
async function getUnlockState(uid, level, opts = {}) {
  // テスト用: 解放状態の取得が遅い状況を再現する
  const delayMs = Math.max(0, Math.min(30000,
    Number(process.env.FISHING_UNLOCK_DELAY_MS) || 0));
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const cfg = authConfig();
  const bypass = !uid || !cfg.configured;
  const islands = {};
  if (bypass) {
    for (const isl of ISLANDS) {
      const progress = islandUnlockProgress(isl, { level: validLevel(level) });
      islands[isl.id] = {
        unlocked: true,
        conditions: progress.conditions.map((c) => ({ ...c, done: true })),
      };
    }
    return {
      bypass: true, islands,
      stats: { totalCatches: 0, mutantCatches: 0, dexSpecies: 0, questClaimed: 0 },
    };
  }
  const fs2 = featureStore(cfg);
  // クエスト達成数と釣果統計は独立なので並列に読む
  const [questClaimed, stats] = await Promise.all([
    fs2 && fs2.countClaimedQuests ? fs2.countClaimedQuests(uid) : 0,
    opts.walletLockHeld
      ? ensureCatchStatsLocked(cfg, uid)
      : withWalletLock(uid, () => ensureCatchStatsLocked(cfg, uid)),
  ]);
  const ctx = { level: validLevel(level), stats, questClaimed };
  for (const isl of ISLANDS) islands[isl.id] = islandUnlockProgress(isl, ctx);
  return {
    bypass: false, islands,
    stats: {
      totalCatches: stats.totalCatches,
      mutantCatches: stats.mutantCatches,
      dexSpecies: Object.keys(stats.species || {}).length,
      questClaimed,
    },
  };
}
// 入室中プレイヤーの解放状態を更新し、新しく解放された島があれば通知する。
// 同時実行は1本にまとめる（join直後の取得とクライアント再取得が
// 重なってDBを二重に叩かないように）。取得に失敗したら前回状態を
// 維持し、空統計の未解放判定で上書きしない。成功したらSSEで
// unlock_state を送り、join応答に間に合わなかった場合も画面が
// 正しい表示へ更新されるようにする。
function refreshPlayerUnlocks(p, opts = {}) {
  if (!p) return Promise.resolve(null);
  if (p.unlockRefreshPromise) return p.unlockRefreshPromise;
  const run = (async () => {
    for (;;) {
      const prev = p.unlockState && p.unlockState.islands;
      const levelAtStart = p.level;
      let state = null;
      try {
        state = await getUnlockState(p.discordId, levelAtStart);
      } catch (_) {
        p.unlockRefreshErrorAt = Date.now();
        return p.unlockState || null;
      }
      p.unlockState = state;
      p.unlockCheckedAt = Date.now();
      p.unlockRefreshErrorAt = 0;
      sendTo(p, 'unlock_state', { unlocks: state });
      if (prev && !opts.silent) {
        for (const isl of ISLANDS) {
          if (isl.unlock && state.islands[isl.id] && state.islands[isl.id].unlocked
              && prev[isl.id] && !prev[isl.id].unlocked) {
            sendTo(p, 'island_unlocked', {
              islandId: isl.id, islandName: isl.name, icon: isl.icon,
            });
          }
        }
      }
      // 取得中にレベルが変わっていたら、そのレベルで判定し直す
      if (p.level === levelAtStart) return state;
    }
  })();
  p.unlockRefreshPromise = run;
  run.finally(() => {
    if (p.unlockRefreshPromise === run) p.unlockRefreshPromise = null;
  }).catch(() => {});
  return run;
}
function isIslandUnlockedCached(p, islandId) {
  const isl = islandById(islandId);
  if (!isl || !isl.unlock) return true;
  if (!p || !p.discordId) return true; // ゲスト（開発環境）のみ。管理者も解放が必要
  const entry = p.unlockState && p.unlockState.islands
    && p.unlockState.islands[islandId];
  return !!(entry && entry.unlocked);
}
// 釣り・ポータル等の可否判定用。キャッシュで解放済みなら即許可し、
// 未取得・未解放キャッシュのときだけ取得完了を待つ（上限つき）。
// 取得が間に合わない／失敗した場合は pending=true で返し、呼び出し側は
// 「未解放」ではなく「確認中」として拒否する（未解放の人が釣れて
// しまう穴は作らず、解放済みの人を未解放扱いにもしない）。
async function ensureIslandUnlocked(p, islandId, timeoutMs = 8000) {
  const isl = islandById(islandId);
  if (!isl || !isl.unlock || !p || !p.discordId) {
    return { unlocked: true, pending: false, entry: null };
  }
  const entryOf = () => (p.unlockState && p.unlockState.islands
    && p.unlockState.islands[islandId]) || null;
  if (isIslandUnlockedCached(p, islandId)) {
    return { unlocked: true, pending: false, entry: entryOf() };
  }
  const checkedBefore = p.unlockCheckedAt || 0;
  let timedOut = false;
  await Promise.race([
    refreshPlayerUnlocks(p, { silent: true }).catch(() => {}),
    new Promise((r) => setTimeout(() => { timedOut = true; r(); }, timeoutMs)),
  ]);
  if (isIslandUnlockedCached(p, islandId)) {
    return { unlocked: true, pending: false, entry: entryOf() };
  }
  const fresh = (p.unlockCheckedAt || 0) > checkedBefore;
  return {
    unlocked: false,
    // 新しい判定が取れていれば本当に未解放。取れていなければ保留
    pending: timedOut || !fresh,
    entry: entryOf(),
  };
}
// 未解放／判定保留の拒否レスポンス本文（409用）
function islandLockedData(island, result) {
  const entry = result && result.entry;
  if (result && result.pending) {
    return {
      ok: false,
      error: `⏳ ${island.name}の解放状態を確認中だよ。少し待ってからもう一度試してね`,
      lockedIsland: island.id,
      unlock: entry || null,
      unlockPending: true,
    };
  }
  return {
    ok: false,
    error: `🔒 ${island.name}はまだ解放されていないよ（${unlockSummaryText(island, entry)}）`,
    lockedIsland: island.id,
    unlock: entry || null,
  };
}
// 最寄りの解放済み島（救済・保存位置用。キャッシュ判定）
function nearestUnlockedDockIsland(p, x, z) {
  let best = null, bestD = Infinity;
  for (const isl of ISLANDS) {
    if (isl.portal) continue; // ポータル島は船の戻り先にしない
    if (!isIslandUnlockedCached(p, isl.id)) continue;
    const d = dockPoint(isl);
    const dist = Math.hypot(x - d.x, z - d.z);
    if (dist < bestD) { bestD = dist; best = isl; }
  }
  return best || islandById('home');
}

// 鑑定: 料金は価格の12%（最低10）、1匹につき3回まで。
// 確率で変異が付く/1段階上がる。鑑定では2つ目は付かない
// （二重変異は釣り上げたときだけ）。
// なし→下表の確率で変異が1つ付く（合計約20.8%、残りは変化なし）。
// 変異ありは40%で1段階アップ（VARIANTSの倍率昇順）。
// 二重変異の魚は「低い方」を上げる。ただし上げると高い方と同種に
// なる場合は高い方を上げる（同種重複を作らない）。合計倍率が上限
// 30倍に達した魚と、上げられる変異が無い魚（宇宙単体、竜鱗＋宇宙）
// は対象外。
// 表はVARIANTSのindex 1.. に対応する付与確率（段階が上がるほど稀。
// 幽霊／溶岩の逆転は解消済み）。
// 期待値: 変異なし魚への1回は期待倍率約1.159倍で、料金12%を引いて
// 約+3.9%。3回上限まで最適に繰り返しても期待値は額面の約1.10倍に
// 収まる。二重変異でも1回の純期待は最大約+1.3%（良型＋発光など）で、
// 最適繰り返しでも約1.03倍まで（上限30倍の頭打ちも効く）。
// 回数は魚レコードの appraised に残るため、贈り物で渡しても
// リセットされない。
const APPRAISE_FROM_NONE = [
  0.155, 0.028, 0.010, 0.005, 0.003, 0.002, 0.0014, 0.001, 0.0007,
  0.0005, 0.00038, 0.00028, 0.00019, 0.00011, 0.00007, 0.000055,
  0.00004, 0.000028, 0.000019, 0.000011, 0.000006,
];
const APPRAISE_MAX = 3;
const APPRAISE_UP_RATE = 0.40;
function appraiseFee(price) {
  // ルミ版は価格が小さいため最低1ルミ・5%（緩和価格式では鑑定の
  // 期待上昇が約+4〜5%のため、現行12%・最低10は過大）
  return LUMI_MODE
    ? Math.max(1, Math.ceil(price * 0.05))
    : Math.max(10, Math.ceil(price * 0.12));
}
// 鑑定で上げる対象（entries は倍率降順）。戻り値は entries 内の位置、
// 上げられるものが無ければ -1。変異なしは対象外として -1（付与抽選側）。
function appraiseTargetPos(entries) {
  const list = normalizeMutations(entries || []);
  if (!list.length) return -1;
  if (mutationTotalMult(list) >= MUTATION_TOTAL_CAP) return -1;
  const idx = list.map((v) => VARIANTS.findIndex((x) => x[0] === v[0]));
  if (list.length === 1) return idx[0] < VARIANTS.length - 1 ? 0 : -1;
  // 二重: 低い方（位置1）を優先。上げると同種になるなら高い方（位置0）
  if (idx[1] + 1 < idx[0]) return 1;
  return idx[0] < VARIANTS.length - 1 ? 0 : -1;
}
async function walletAppraise(store, user, body) {
  const txId = validTxId(body.txId) || ('appraise:' + crypto.randomBytes(8).toString('hex'));
  return withWalletLock(user.id, async () => {
    const fingerprint = 'appraise:' + String(body.fishId || '');
    const replay = await txReplay(store, txId, user.id, {
      kind: 'appraise', fingerprint,
      legacyMatch: (tx, result) => !!result && result.fishId === body.fishId,
    });
    if (replay && replay.dup) return { status: 200, data: replay.dup };
    if (replay) return txConflict();
    const bag = await store.listBag(user.id);
    const rec = bag.find((r) => r.id === body.fishId);
    if (!rec) return { status: 400, data: { ok: false, error: '記録のない魚は鑑定できないよ' } };
    if (rec.fish && rec.fish.locked) {
      return { status: 409, data: { ok: false, error: '保存中の魚は鑑定できないよ（🔒を外してね）' } };
    }
    const curEntries = fishMutationEntries(rec.fish);
    const targetPos = appraiseTargetPos(curEntries);
    if (curEntries.length && targetPos < 0) {
      return {
        status: 409,
        data: { ok: false, error: 'この魚の変異はもう上限だよ（鑑定できない）' },
      };
    }
    if (((rec.fish && rec.fish.appraised) || 0) >= APPRAISE_MAX) {
      return { status: 409, data: { ok: false, error: `鑑定は1匹${APPRAISE_MAX}回までだよ` } };
    }
    const fee = appraiseFee(rec.price);
    const before = await walletView(store, user);
    if (before.balance < fee) {
      return { status: 400, data: { ok: false, error: `${CURRENCY_NAME}が足りないよ`, balance: before.balance, price: fee } };
    }
    let nextEntries = curEntries;
    const r = Math.random();
    if (!curEntries.length) {
      // 高い段階から判定する（累積確率）
      let acc = 0;
      for (let i = APPRAISE_FROM_NONE.length - 1; i >= 0; i--) {
        acc += APPRAISE_FROM_NONE[i];
        if (r < acc) { nextEntries = [VARIANTS[i + 1]]; break; }
      }
    } else if (r < APPRAISE_UP_RATE) {
      const upgraded = curEntries.slice();
      const curIdx = VARIANTS.findIndex(
        (v) => v[0] === curEntries[targetPos][0]);
      upgraded[targetPos] = VARIANTS[curIdx + 1];
      nextEntries = normalizeMutations(upgraded);
    }
    const fish = { ...rec.fish };
    const oldMult = mutationTotalMult(curEntries);
    const newMult = applyMutationsToFish(fish, nextEntries);
    fish.appraised = (fish.appraised || 0) + 1;
    // ルミ版は変異緩和係数の比で価格を更新する（makeFish と整合）
    const lumiFactor = (m) => 1 + (Math.min(m, MUTATION_TOTAL_CAP) - 1) * 0.3;
    const newPrice = LUMI_MODE
      ? Math.max(1, Math.round(rec.price * lumiFactor(newMult) / lumiFactor(oldMult)))
      : Math.max(1, Math.round(rec.price * newMult / oldMult));
    fish.price = newPrice;
    const fromNames = curEntries.map((v) => v[0]);
    const toNames = nextEntries.map((v) => v[0]);
    const result = {
      ...before, balance: before.balance - fee,
      pendingDelta: before.pendingDelta - fee,
      bag: before.bag.map((f) => (f.id === rec.id
        ? {
          ...f,
          mutations: fish.mutations,
          mutation: fish.mutation, mutation2: fish.mutation2,
          mutationMult: newMult,
          variant: fish.variant, variant2: fish.variant2,
          variantMult: newMult,
          price: newPrice, appraised: fish.appraised,
        }
        : f)),
      fee, changed: fromNames.join('/') !== toNames.join('/'),
      fromMutation: fromNames.length ? fromNames.join('・') : 'なし',
      toMutation: toNames.length ? toNames.join('・') : 'なし',
      fromMutations: fromNames, toMutations: toNames,
      fishId: rec.id, txId, _txFingerprint: fingerprint,
    };
    // 台帳を先に確定させる。挿入できない場合は魚を変更しない
    const inserted = await insertLedgerChecked(store, {
      tx_id: txId, discord_id: user.id, delta: -fee, kind: 'appraise',
      detail: `鑑定 ${fish.name}`, created_at: Date.now(),
      synced_at: null, result_json: JSON.stringify(result),
    });
    if (!inserted) return txConflict();
    await store.updateBag(user.id, rec.id, fish, newPrice);
    return { status: 200, data: publicTxResult(result) };
  });
}
// 保存（ロック）切替
async function walletSetLock(store, user, body) {
  return withWalletLock(user.id, async () => {
    const bag = await store.listBag(user.id);
    const rec = bag.find((r) => r.id === body.fishId);
    if (!rec) return { status: 400, data: { ok: false, error: 'その魚はバッグにいないよ' } };
    const fish = { ...rec.fish, locked: body.locked === true };
    await store.updateBag(user.id, rec.id, fish, rec.price);
    const view = await walletView(store, user);
    return { status: 200, data: { ...view, fishId: rec.id, locked: fish.locked } };
  });
}
// 贈り物（手紙）: 自分のサーバーバッグから相手の受け取り箱へ移管
async function giftSend(store, fs2, user, body) {
  const toId = typeof body.toId === 'string' ? body.toId : '';
  if (!/^\d{5,25}$/.test(toId)) {
    return { status: 400, data: { ok: false, error: '送り先が見つからないよ' } };
  }
  if (toId === user.id) {
    return { status: 400, data: { ok: false, error: '自分には送れないよ' } };
  }
  const toName = await fs2.accountName(toId);
  if (!toName) {
    return { status: 404, data: { ok: false, error: 'その人はまだ釣り場に来ていないよ' } };
  }
  const message = sanitizeText(body.message, 80);
  return withWalletLock(user.id, async () => {
    const bag = await store.listBag(user.id);
    const rec = bag.find((r) => r.id === body.fishId);
    if (!rec) return { status: 400, data: { ok: false, error: 'その魚はバッグにいないよ' } };
    if (rec.fish && rec.fish.locked) {
      return { status: 409, data: { ok: false, error: '保存中の魚は送れないよ（🔒を外してね）' } };
    }
    const fish = { ...rec.fish };
    delete fish.locked;
    const gift = {
      id: 'g' + crypto.randomBytes(8).toString('hex'),
      from_id: user.id, from_name: user.name,
      to_id: toId, to_name: toName, message,
      fish_json: JSON.stringify(fish), price: rec.price,
      created_at: Date.now(), claimed_at: null,
    };
    await fs2.addGift(gift);
    await store.markSold(user.id, [rec.id]);
    for (const p of players.values()) {
      if (p.discordId === toId) {
        sendTo(p, 'gift_received', {
          fromName: user.name, fishName: fish.name, message,
        });
      }
    }
    const view = await walletView(store, user);
    return {
      status: 200,
      data: { ...view, sentTo: toName, fishName: fish.name },
    };
  });
}
function publicGift(g) {
  const f = g.fish || {};
  const entries = fishMutationEntries(f);
  return {
    id: g.id, fromName: g.from_name, message: g.message || '',
    at: g.created_at, price: g.price,
    fish: {
      name: f.name, rarity: f.rarity,
      mutations: entries.map((v) => ({ name: v[0], mult: v[1] })),
      mutation: entries.length ? entries[0][0] : (f.mutation || f.variant || 'なし'),
      mutation2: entries.length > 1 ? entries[1][0] : null,
      mutationMult: entries.length ? mutationTotalMult(entries)
        : (f.mutationMult || f.variantMult || 1),
      size: f.size,
      weightKg: f.weightKg, price: g.price,
    },
  };
}
async function giftClaim(store, fs2, user, body) {
  return withWalletLock(user.id, async () => {
    const gifts = await fs2.listGifts(user.id);
    const g = gifts.find((x) => x.id === body.giftId);
    if (!g) return { status: 404, data: { ok: false, error: 'その贈り物はないよ' } };
    const bag = await store.listBag(user.id);
    if (bag.length >= BAG_MAX) {
      return { status: 409, data: { ok: false, error: 'バッグが満杯だよ。先に売って空けてね' } };
    }
    const claimed = await fs2.claimGift(g.id, user.id);
    if (!claimed) return { status: 409, data: { ok: false, error: 'その贈り物はもう受け取り済みだよ' } };
    const fish = { ...claimed.fish, price: claimed.price };
    delete fish.locked;
    const rec = await store.addBag(user.id, fish);
    if (!rec) return { status: 409, data: { ok: false, error: 'バッグが満杯だよ' } };
    const view = await walletView(store, user);
    return {
      status: 200,
      data: {
        ...view, claimedFish: publicBagFish(rec),
        gifts: (await fs2.listGifts(user.id)).map(publicGift),
      },
    };
  });
}

// Bot同期APIの認証（共有秘密。未設定なら同期無効）
function coinSyncAuth(req) {
  const secret = coinSyncSecret();
  if (!secret) return 'unconfigured';
  const given = String(req.headers['x-coin-sync-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'bad';
  return 'ok';
}


// ================= ワールド定義の保存・リアルタイム追加 =================
// 追加した島・魚はTurso（fishing_world_defs）に保存し、再起動後も残る。
// テスト用メモリストア（FISHING_WALLET_STORE=memory）ではメモリに保持。
// どちらも無い環境（ゲスト開発）ではメモリのみで、再起動で消える。
const memoryWorldStore = { islands: new PrefixedMap(), fish: new PrefixedMap() }; // fish: islandId\nname -> {islandId, def}
let worldTableReady = null;
function ensureWorldTable(cfg) {
  if (!worldTableReady) {
    worldTableReady = tursoExec(cfg,
      `CREATE TABLE IF NOT EXISTS fishing_world_defs (
         kind TEXT, id TEXT, def_json TEXT, updated_at INTEGER,
         PRIMARY KEY (kind, id)
       )`, [])
      .catch((err) => { worldTableReady = null; throw err; });
  }
  return worldTableReady;
}
function worldStoreKind(cfg) {
  if ((process.env.FISHING_WALLET_STORE || '').trim() === 'memory') return 'memory';
  return cfg.configured ? 'turso' : 'volatile';
}
async function worldStoreLoad(cfg) {
  const kind = worldStoreKind(cfg);
  if (kind === 'turso') {
    await ensureWorldTable(cfg);
    const out = await tursoExec(cfg,
      'SELECT kind, id, def_json FROM fishing_world_defs', []);
    const islands = [];
    const fish = {};
    for (const [k, id, json] of out.rows) {
      let def = null;
      try { def = JSON.parse(json); } catch (_) { continue; }
      if (k === 'island') islands.push(def);
      else if (k === 'fish' && def && def.islandId && def.fish) {
        (fish[def.islandId] = fish[def.islandId] || []).push(def.fish);
      }
    }
    return { islands, fish };
  }
  const fish = {};
  for (const rec of memoryWorldStore.fish.values()) {
    (fish[rec.islandId] = fish[rec.islandId] || []).push(rec.def);
  }
  return { islands: [...memoryWorldStore.islands.values()], fish };
}
async function worldStorePutIsland(cfg, def) {
  const kind = worldStoreKind(cfg);
  if (kind === 'turso') {
    await ensureWorldTable(cfg);
    await tursoExec(cfg,
      `INSERT INTO fishing_world_defs (kind, id, def_json, updated_at)
       VALUES ('island', ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET
         def_json = excluded.def_json, updated_at = excluded.updated_at`,
      [def.id, JSON.stringify(def), Date.now()]);
  } else {
    memoryWorldStore.islands.set(def.id, def);
  }
}
async function worldStoreDeleteIsland(cfg, id) {
  const kind = worldStoreKind(cfg);
  if (kind === 'turso') {
    await ensureWorldTable(cfg);
    await tursoExec(cfg,
      "DELETE FROM fishing_world_defs WHERE kind = 'island' AND id = ?", [id]);
    await tursoExec(cfg,
      "DELETE FROM fishing_world_defs WHERE kind = 'fish' AND id LIKE ?",
      [id + '\n%']);
  } else {
    memoryWorldStore.islands.delete(id);
    for (const key of [...memoryWorldStore.fish.keys()]) {
      if (key.startsWith(id + '\n')) memoryWorldStore.fish.delete(key);
    }
  }
}
async function worldStorePutFish(cfg, islandId, def) {
  const kind = worldStoreKind(cfg);
  const key = islandId + '\n' + def.name;
  if (kind === 'turso') {
    await ensureWorldTable(cfg);
    await tursoExec(cfg,
      `INSERT INTO fishing_world_defs (kind, id, def_json, updated_at)
       VALUES ('fish', ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET
         def_json = excluded.def_json, updated_at = excluded.updated_at`,
      [key, JSON.stringify({ islandId, fish: def }), Date.now()]);
  } else {
    memoryWorldStore.fish.set(key, { islandId, def });
  }
}
async function worldStoreDeleteFish(cfg, islandId, name) {
  const kind = worldStoreKind(cfg);
  const key = islandId + '\n' + name;
  if (kind === 'turso') {
    await ensureWorldTable(cfg);
    await tursoExec(cfg,
      "DELETE FROM fishing_world_defs WHERE kind = 'fish' AND id = ?", [key]);
  } else {
    memoryWorldStore.fish.delete(key);
  }
}

// 保存済み定義の読み込み（起動時＋初回API時。不正な定義は読み飛ばす）
let worldLoadPromise = null;
function ensureWorldLoaded() {
  if (!worldLoadPromise) {
    worldLoadPromise = (async () => {
      if (LUMI_MODE) return; // ルミ版は組み込みのよりみち島だけ（追加島・魚なし）
      const cfg = authConfig();
      if (worldStoreKind(cfg) !== 'turso') return;
      try {
        const loaded = await worldStoreLoad(cfg);
        const islands = [];
        for (const raw0 of loaded.islands) {
          if (BUILTIN_ISLAND_IDS.has(raw0 && raw0.id)) continue;
          // 島拡大前のカスタム島は中心を2.5倍展開して新配置へ移行する
          const raw = (raw0 && Number(raw0.worldVer) >= WORLD_VER)
            ? raw0
            : { ...raw0, ox: Number(raw0 && raw0.ox) * CENTER_SPREAD,
                oz: Number(raw0 && raw0.oz) * CENTER_SPREAD };
          // 重なり判定は読み込み済み分も含めて行うため一時的に差し替える
          const prevCustom = customIslands;
          customIslands = islands;
          rebuildWorld();
          const v = validateIslandDef(raw, { excludeId: raw.id });
          customIslands = prevCustom;
          if (v.error) {
            console.error('world def skipped (island):', v.error);
            continue;
          }
          islands.push(v.def);
        }
        customIslands = islands.slice(0, Math.max(0, MAX_ISLANDS - BUILTIN_ISLANDS.length));
        const fish = {};
        rebuildWorld();
        for (const [islandId, list] of Object.entries(loaded.fish || {})) {
          if (!islandById(islandId)) continue;
          const existing = new Set(allFishDefs().map((f) => f.name));
          for (const raw of list) {
            const v = validateFishDef(raw);
            if (v.error || existing.has(v.def.name)) continue;
            existing.add(v.def.name);
            (fish[islandId] = fish[islandId] || []).push(v.def);
          }
        }
        customFish = fish;
        rebuildWorld();
        worldVersion += 1;
      } catch (err) {
        // DB障害時は組み込み定義だけで続行（ゲームは止めない）
        console.error('world def load failed:', String(err && err.message || err).slice(0, 80));
        customIslands = [];
        customFish = {};
        rebuildWorld();
      }
    })();
  }
  return worldLoadPromise;
}

// 定義変更を全クライアントへ即時配信（再読み込みなしで島が出現する）
function broadcastWorld(changed) {
  worldVersion += 1;
  broadcast('world', { ...worldDef(), changed: changed || null });
}

// 管理者認証：管理者のDiscordセッション、または共有秘密（COIN_SYNC_SECRET）
function adminAuth(req) {
  const cfg = authConfig();
  const user = cfg.configured ? sessionUser(req) : null;
  if (user && user.id === ADMIN_DISCORD_ID) return true;
  return coinSyncAuth(req) === 'ok';
}

// レベルアップに必要なXP（クライアントの xpNeed と同一式）
function xpNeedForLevel(level) { return Math.round(70 * Math.pow(level, 1.08)); }

// ---- ゲーム内管理者パネル（魚付与・次回釣果固定・レベル・コイン） ----
// 使えるのは管理者のDiscordセッションのみ。島追加APIと違い共有秘密では
// 使えない（自分のバッグ・残高・レベルを操作するため本人セッション必須）。
function adminPanelUser(req) {
  const cfg = authConfig();
  const user = cfg.configured ? sessionUser(req) : null;
  return (user && user.id === ADMIN_DISCORD_ID) ? user : null;
}
// ---- 観戦スペース専用管理API（/api/admin/space/*） ----
// Museスペース「釣り3D観戦」の管理タブ用。管理者のDiscordセッションは
// スペースから使えないため、専用キー（ヘッダー x-space-admin-key）で守る。
// サーバーには平文を置かずSHA-256ハッシュだけを持つ。環境変数
// SPACE_ADMIN_KEY_SHA256 があればそちらを優先（テスト・キー回転用）。
const SPACE_ADMIN_KEY_SHA256 =
  '1aea5b5d7c59198390dc47980f8240d09a41653e9191b4ea3a4c291d0e6136ec';
function spaceAdminAuth(req) {
  const given = String(req.headers['x-space-admin-key'] || '');
  if (!given) return false;
  const expectHex = /^[0-9a-f]{64}$/.test(process.env.SPACE_ADMIN_KEY_SHA256 || '')
    ? process.env.SPACE_ADMIN_KEY_SHA256 : SPACE_ADMIN_KEY_SHA256;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = Buffer.from(expectHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// スペース管理タブ用の入室中プレイヤー一覧（Discord IDは出さない）
function spaceAdminPlayers() {
  return [...players.values()]
    .filter((q) => !q.spectator)
    .map((q) => {
      const hit = islandAt(q.x, q.z);
      return {
        playerId: q.id, name: q.name, level: q.level || 1,
        autoGranted: !!q.autoGranted,
        island: hit && hit.island ? hit.island.id : null,
        islandName: hit && hit.island ? hit.island.name : null,
      };
    });
}
// 付与用魚カタログ（全島の海・ため池。魚名は一意なので名前がID代わり）
function spaceAdminFishCatalog() {
  const out = [];
  for (const isl of ISLANDS) {
    for (const f of isl.fish) {
      out.push({
        name: f.name, island: isl.id, islandName: isl.name,
        water: 'sea', rarity: f.rarity, minCm: f.minCm, maxCm: f.maxCm,
      });
    }
    for (const f of (isl.pondFish || [])) {
      out.push({
        name: f.name, island: isl.id, islandName: isl.name,
        water: 'pond', rarity: f.rarity, minCm: f.minCm, maxCm: f.maxCm,
      });
    }
  }
  return out;
}
// 魚名から定義を探す（全島の海・ため池。魚名は全島で一意）
function findFishDef(name) {
  if (typeof name !== 'string' || !name) return null;
  for (const isl of ISLANDS) {
    const sea = isl.fish.find((f) => f.name === name);
    if (sea) return { def: sea, island: isl, water: 'sea' };
    const pond = (isl.pondFish || []).find((f) => f.name === name);
    if (pond) return { def: pond, island: isl, water: 'pond' };
  }
  return null;
}
// パネル指定（魚名・変異名・サイズ）から釣果を作る。不正なら {error}
function adminFishFromSpec(body) {
  const hit = findFishDef(body && body.name);
  if (!hit) return { error: 'その魚はないよ' };
  // 変異は2つまで指定できる（variant/variant2、mutations配列でも可）。
  // 'なし'は無指定として扱い、同種の重複指定はエラー。
  const rawNames = (body && Array.isArray(body.mutations))
    ? body.mutations.map((x) => (typeof x === 'string' ? x : x && x.name))
    : [body && (body.variant || body.mutation),
      body && (body.variant2 || body.mutation2)];
  const names = rawNames.filter(
    (n) => typeof n === 'string' && n && n !== 'なし');
  for (const name of names) {
    if (!variantByName(name)) return { error: 'その変異はないよ' };
  }
  if (new Set(names).size !== names.length) {
    return { error: '同じ変異は2つ付けられないよ' };
  }
  if (names.length > 2) return { error: '変異は2つまでだよ' };
  const entries = normalizeMutations(names);
  const size = (body && Number.isFinite(Number(body.size)))
    ? Number(body.size) : hit.def.maxCm;
  return {
    fish: makeFish(hit.def, entries, size),
    spec: {
      name: hit.def.name,
      variant: entries.length ? entries[0][0] : 'なし',
      variant2: entries.length > 1 ? entries[1][0] : null,
      mutations: entries.map((v) => v[0]),
      size: Math.max(hit.def.minCm, Math.min(hit.def.maxCm, Math.floor(size) || hit.def.maxCm)),
    },
    island: hit.island, water: hit.water,
  };
}
function adminPlayerOf(user) {
  return [...players.values()].find((q) => q.discordId === user.id) || null;
}

// セーブJSONの検証（主要フィールドの型チェック程度）
function validateSaveData(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  for (const key of ['coins', 'xp', 'level', 'count', 'updatedAt', 'version']) {
    if (v[key] !== undefined && !Number.isFinite(v[key])) return false;
  }
  for (const key of ['ownedRods', 'ownedBoats', 'bag']) {
    if (v[key] !== undefined && !Array.isArray(v[key])) return false;
  }
  if (v.stones !== undefined && !Number.isFinite(v.stones)) return false;
  for (const key of ['baitStock', 'book', 'enchants']) {
    if (v[key] !== undefined
      && (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key]))) return false;
  }
  // 図鑑（魚名 -> {n: 釣った数, max: 最大サイズcm}。自己ベスト判定の正本）。
  // クライアントは読み込み時に整形してから送るので、形が違うものは弾く
  if (v.book !== undefined) {
    const entries = Object.entries(v.book);
    if (entries.length > 1000) return false;
    for (const [name, e] of entries) {
      if (!name || name.length > 64) return false;
      if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
      for (const key of ['n', 'max']) {
        if (e[key] !== undefined && (!Number.isFinite(e[key]) || e[key] < 0)) return false;
      }
    }
  }
  for (const key of ['rodId', 'boatId', 'baitId']) {
    if (v[key] !== undefined && v[key] !== null && typeof v[key] !== 'string') return false;
  }
  return true;
}

const indexHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const adminHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'admin.html'));
// 配信HTMLへモードを注入する。ルミ版は通貨表記「コイン」を全て
// 「ルミ」へ置換する（クライアントの表示文言・ヘルプ含む）。
// コイン版はトークン置換のみで従来と同一表示。
function serveHtml(buf) {
  let html = buf.toString('utf8')
    .replaceAll('__FISHING_MODE_VALUE__', FISHING_MODE);
  if (LUMI_MODE) html = html.replaceAll('コイン', 'ルミ');
  return html;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(serveHtml(indexHtml()));
    }
    // 管理画面（別ページ）。HTML自体は誰でも開けるが、データ取得・保存は
    // /api/admin/world/* が管理者セッション（または共有秘密）で守る。
    // 未ログイン・管理者以外には画面側でその旨を表示する。
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(serveHtml(adminHtml()));
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true, players: visibleCount(),
        mode: FISHING_MODE, currency: CURRENCY_NAME,
      });
    }

    // ---- 観戦用公開API（認証なし・読み取り専用）----
    // 外部ページ（Museスペース等）から今の様子を3D表示するためのもの。
    // 返すのは表示に必要な公開情報だけ（publicPlayer相当＋釣果フィード直近10件）。
    // Discord ID・トークン・残高・セーブ等の私的情報は含めない。
    // スペクテーター中の管理者は含めない（本人以外に見せない仕様を維持）。
    if (req.method === 'GET' && url.pathname === '/api/spectate') {
      const list = [...players.values()]
        .filter((p) => !p.spectator).map(publicPlayer);
      return sendJson(res, 200, {
        ok: true,
        count: list.length,
        players: list,
        feed: feed.slice(-10).map((e) => ({
          name: e.name, color: e.color, at: e.at,
          fish: e.fish ? {
            name: e.fish.name, rarity: e.fish.rarity,
            size: e.fish.size, color: e.fish.color, model: e.fish.model,
            mutation: e.fish.mutation || e.fish.variant || null,
            mutation2: e.fish.mutation2 || e.fish.variant2 || null,
          } : null,
        })),
        at: Date.now(),
      }, { 'Access-Control-Allow-Origin': '*' });
    }

    // ---- Discordログイン＋アカウント保存 ----
    if (req.method === 'GET' && url.pathname === '/api/me') {
      const cfg = authConfig();
      return sendJson(res, 200, {
        ok: true, configured: cfg.configured,
        mode: FISHING_MODE, currency: CURRENCY_NAME,
        user: cfg.configured ? sessionUser(req) : null,
      });
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord') {
      const cfg = authConfig();
      if (!cfg.configured) return sendJson(res, 503, { ok: false, error: 'Discordログインは未設定です' });
      const { origin, secure } = requestOrigin(req);
      const state = crypto.randomBytes(24).toString('hex');
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: origin + '/auth/discord/callback',
        response_type: 'code',
        scope: 'identify',
        state,
      });
      const next = url.searchParams.get('next') || '';
      const cookies = [cookieHeader(STATE_COOKIE, state, 600, secure)];
      if (AUTH_NEXT_ALLOWED.includes(next)) {
        cookies.push(cookieHeader(NEXT_COOKIE, next, 600, secure));
      }
      res.writeHead(302, {
        Location: 'https://discord.com/oauth2/authorize?' + params.toString(),
        'Set-Cookie': cookies,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord/callback') {
      const cfg = authConfig();
      const { origin, secure } = requestOrigin(req);
      const nextRaw = parseCookies(req)[NEXT_COOKIE] || '';
      const nextPath = AUTH_NEXT_ALLOWED.includes(nextRaw) ? nextRaw : '/';
      const fail = (reason) => {
        console.error('discord auth failed:', reason || 'unknown');
        res.writeHead(302, {
          Location: nextPath + '?auth=error&reason=' + encodeURIComponent(reason || 'unknown'),
          'Set-Cookie': [
            cookieHeader(STATE_COOKIE, '', 0, secure),
            cookieHeader(NEXT_COOKIE, '', 0, secure),
          ],
          'Cache-Control': 'no-store',
        });
        return res.end();
      };
      if (!cfg.configured) return fail('config');
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      const cookieState = parseCookies(req)[STATE_COOKIE] || '';
      const stateOk = state && cookieState
        && state.length === cookieState.length
        && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookieState));
      if (!code || !stateOk) return fail('state');
      try {
        const discordUA = 'DiscordBot (https://yorimichi-fishing.onrender.com, 1.0)';
        const redirectUri = origin + '/auth/discord/callback';
        // AUTH_RELAY_URL設定時はCloudflare Worker経由（429回避）、未設定時は直接Discordへ
        const exchangeCode = () => (cfg.relayUrl
          ? fetchWithTimeout(cfg.relayUrl + '/token', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': discordUA,
              'x-relay-key': cfg.relayKey,
            },
            body: JSON.stringify({ code, redirect_uri: redirectUri }),
          })
          : fetchWithTimeout('https://discord.com/api/v10/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': discordUA },
            body: new URLSearchParams({
              client_id: cfg.clientId,
              client_secret: cfg.clientSecret,
              grant_type: 'authorization_code',
              code,
              redirect_uri: redirectUri,
            }).toString(),
          }));
        let tokenRes = await exchangeCode();
        if (tokenRes.status === 429) {
          const wait = Math.min(5000, Math.max(500,
            (Number(tokenRes.headers.get('retry-after')) || 1) * 1000));
          await new Promise((r) => setTimeout(r, wait));
          tokenRes = await exchangeCode();
        }
        if (!tokenRes.ok) return fail('token' + tokenRes.status);
        const tokenData = await tokenRes.json().catch(() => null);
        if (!tokenData || !tokenData.access_token) return fail('token');
        const meRes = cfg.relayUrl
          ? await fetchWithTimeout(cfg.relayUrl + '/me', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': discordUA,
              'x-relay-key': cfg.relayKey,
            },
            body: JSON.stringify({ access_token: tokenData.access_token }),
          })
          : await fetchWithTimeout('https://discord.com/api/v10/users/@me', {
            headers: { Authorization: 'Bearer ' + tokenData.access_token, 'User-Agent': discordUA },
          });
        if (!meRes.ok) return fail('user' + meRes.status);
        const me = await meRes.json().catch(() => null);
        if (!me || !/^\d{5,25}$/.test(String(me.id || ''))) return fail('user');
        const user = {
          id: String(me.id),
          name: sanitizeText(me.global_name || me.username || '', 32) || 'ゲスト',
        };
        await ensureAccountsTable(cfg);
        await tursoExec(cfg,
          `INSERT INTO fishing_accounts (discord_id, name, save_json, updated_at)
           VALUES (?, ?, NULL, 0)
           ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name`,
          [user.id, user.name]);
        res.writeHead(302, {
          Location: nextPath + '?auth=ok',
          'Set-Cookie': [
            cookieHeader(SESSION_COOKIE, signSession(user, cfg.sessionSecret),
              Math.floor(SESSION_TTL_MS / 1000), secure),
            cookieHeader(STATE_COOKIE, '', 0, secure),
            cookieHeader(NEXT_COOKIE, '', 0, secure),
          ],
          'Cache-Control': 'no-store',
        });
        return res.end();
      } catch (err) {
        const em = String(err && err.message || '');
        const m = /db http (\d+)/.exec(em);
        if (m) return fail('db' + m[1]);
        return fail(em.startsWith('db sql') ? 'db-sql' : 'db');
      }
    }


    // ワンタイムログインリンク（Discordの /3d釣り で発行、5分・1回限り）
    // Discordアプリ内ブラウザやリンクプレビュー／先読みがGETを先に叩いて
    // nonceを消費してしまう問題を避けるため2段階方式:
    // GETは確認ページを返すだけで消費せず、ボタンのPOSTで初めて
    // nonceを消費してセッションを発行する。
    if (url.pathname === '/auth/link'
        && (req.method === 'GET' || req.method === 'POST')) {
      const cfg = authConfig();
      const { secure } = requestOrigin(req);
      const sendPage = (page) => {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        return res.end(page);
      };
      const errorMessages = {
        config: 'ログインの設定ができていないみたい。管理者に伝えてね',
        expired: 'リンクの期限が切れちゃった（5分間だけ有効だよ）',
        used: 'このリンクはもう使われているよ',
        invalid: 'リンクが正しくないみたい',
        db: 'ログインに失敗しちゃった。少し待ってもう一度試してね',
      };
      const secret = coinSyncSecret();
      if (!cfg.configured || !secret) {
        return sendPage(loginLinkPage({ error: errorMessages.config }));
      }
      let token = url.searchParams.get('t') || '';
      if (req.method === 'POST') {
        try {
          const raw = await readRawBody(req, 4096);
          const ctype = String(req.headers['content-type'] || '');
          if (ctype.includes('application/json')) {
            token = String((JSON.parse(raw || '{}') || {}).t || '');
          } else {
            token = new URLSearchParams(raw).get('t') || '';
          }
        } catch (_) {
          return sendPage(loginLinkPage({ error: errorMessages.invalid }));
        }
      }
      const inspected = inspectLoginLinkToken(token, secret);
      if (!inspected.ok) {
        return sendPage(loginLinkPage({
          error: errorMessages[inspected.reason] || errorMessages.invalid,
        }));
      }
      const user = inspected.user;
      // ルミ版は新世界メンバー確認済み（w2）のリンクだけ入れる。
      // w2なしリンクは nonce を消費せず案内を出す
      if (LUMI_MODE && user.w2 !== true) {
        return sendPage(loginLinkPage({ error: LUMI_W2_ERROR }));
      }
      if (req.method === 'GET') {
        // 先読み・プレビュー対策: ここではnonceを消費しない
        if (await isLoginNonceUsed(cfg, user.nonce)) {
          return sendPage(loginLinkPage({ error: errorMessages.used }));
        }
        return sendPage(loginLinkPage({ token, name: user.name }));
      }
      try {
        if (!(await consumeLoginNonce(cfg, user.nonce, user.expMs))) {
          return sendPage(loginLinkPage({ error: errorMessages.used }));
        }
        if (!memorySaveMode()) {
          await ensureAccountsTable(cfg);
          await tursoExec(cfg,
            `INSERT INTO fishing_accounts (discord_id, name, save_json, updated_at)
             VALUES (?, ?, NULL, 0)
             ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name`,
            [user.id, user.name]);
        }
      } catch (_) {
        return sendPage(loginLinkPage({ error: errorMessages.db }));
      }
      res.writeHead(302, {
        Location: '/?auth=ok',
        'Set-Cookie': cookieHeader(SESSION_COOKIE,
          signSession(user, cfg.sessionSecret),
          Math.floor(SESSION_TTL_MS / 1000), secure),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/auth/logout') {
      const { secure } = requestOrigin(req);
      res.setHeader('Set-Cookie', cookieHeader(SESSION_COOKIE, '', 0, secure));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/save') {
      const cfg = authConfig();
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
      if (lumiAccessDenied(user)) {
        return sendJson(res, 403, { ok: false, error: LUMI_W2_ERROR, code: 'w2_required' });
      }
      if (memorySaveMode()) {
        const rec = await readAccountSave(user.id);
        return sendJson(res, 200, {
          ok: true, save: rec ? rec.save : null,
          updatedAt: rec ? rec.updatedAt : null,
        });
      }
      try {
        await ensureAccountsTable(cfg);
        const out = await tursoExec(cfg,
          'SELECT save_json, updated_at FROM fishing_accounts WHERE discord_id = ?',
          [user.id]);
        const row = out.rows[0];
        if (!row || row[0] === null || row[0] === undefined) {
          return sendJson(res, 200, { ok: true, save: null, updatedAt: null });
        }
        let save = null;
        try { save = JSON.parse(row[0]); } catch (_) { save = null; }
        return sendJson(res, 200, {
          ok: true, save,
          updatedAt: Number.isFinite(row[1]) ? row[1] : null,
        });
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: '保存データを取得できませんでした' });
      }
    }

    if (req.method === 'PUT' && url.pathname === '/api/save') {
      const cfg = authConfig();
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
      if (lumiAccessDenied(user)) {
        return sendJson(res, 403, { ok: false, error: LUMI_W2_ERROR, code: 'w2_required' });
      }
      let raw;
      try {
        raw = await readRawBody(req, SAVE_BODY_LIMIT);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: 'セーブデータが大きすぎます' });
      }
      let save;
      try { save = JSON.parse(raw); } catch (_) {
        return sendJson(res, 400, { ok: false, error: 'セーブデータが不正です' });
      }
      if (!validateSaveData(save)) {
        return sendJson(res, 400, { ok: false, error: 'セーブデータが不正です' });
      }
      if (memorySaveMode()) {
        const updatedAt = await writeAccountSave(user.id, user.name, save);
        if (Number.isFinite(save.level)) {
          for (const q of players.values()) {
            if (q.discordId === user.id) q.level = validLevel(save.level);
          }
        }
        return sendJson(res, 200, { ok: true, updatedAt });
      }
      const updatedAt = Date.now();
      try {
        await ensureAccountsTable(cfg);
        await tursoExec(cfg,
          `INSERT INTO fishing_accounts (discord_id, name, save_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(discord_id) DO UPDATE SET
             name = excluded.name,
             save_json = excluded.save_json,
             updated_at = excluded.updated_at`,
          [user.id, user.name, JSON.stringify(save), updatedAt]);
        if (Number.isFinite(save.level)) {
          for (const q of players.values()) {
            if (q.discordId === user.id) q.level = validLevel(save.level);
          }
        }
        return sendJson(res, 200, { ok: true, updatedAt });
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: '保存できませんでした' });
      }
    }

    // ---- 島解放状態（マップUI用。サーバー記録で判定） ----
    if (req.method === 'GET' && url.pathname === '/api/islands/unlock') {
      const cfg = authConfig();
      const user = cfg.configured ? sessionUser(req) : null;
      if (cfg.configured && !user) {
        return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
      }
      if (lumiAccessDenied(user)) {
        return sendJson(res, 403, { ok: false, error: LUMI_W2_ERROR, code: 'w2_required' });
      }
      const me = user
        ? [...players.values()].find((q) => q.discordId === user.id && !q.spectator)
        : null;
      let level = me ? me.level : 1;
      if (user && !me) {
        const rec = await readAccountSave(user.id).catch(() => null);
        if (rec && rec.save && Number.isFinite(rec.save.level)) {
          level = validLevel(rec.save.level);
        }
      }
      // 取得失敗時は空統計の未解放判定を返さない。前回状態があれば
      // それを返し、無ければ503（クライアントは「確認中」で再取得する）
      let state = null;
      try {
        state = me
          ? await refreshPlayerUnlocks(me, { silent: true })
          : await getUnlockState(user ? user.id : null, level);
      } catch (_) { state = null; }
      if (!state) {
        return sendJson(res, 503, {
          ok: false, error: '解放状態を確認中だよ', unlockPending: true,
        });
      }
      return sendJson(res, 200, { ok: true, level, ...state });
    }

    // ---- ワールド定義（島・魚）の配信とリアルタイム追加 ----
    if (req.method === 'GET' && url.pathname === '/api/world') {
      await ensureWorldLoaded();
      return sendJson(res, 200, { ok: true, ...worldDef() });
    }
    if (url.pathname.startsWith('/api/admin/world')) {
      await ensureWorldLoaded();
      if (!adminAuth(req)) {
        return sendJson(res, 403, { ok: false, error: '管理者だけが使える' });
      }
      if (LUMI_MODE && req.method !== 'GET') {
        return sendJson(res, 403, {
          ok: false, error: 'ルミ版では島・魚の追加はできないよ（よりみち島だけ）',
        });
      }
      const cfg = authConfig();
      try {
        // 管理画面（/admin）用の現在状態。追加島は未マージの生定義
        // （customIslands）も返し、画面側で編集の起点にする。
        // customFish はAPIで後付けされた魚（編集時に島定義へ取り込む）。
        if (req.method === 'GET' && url.pathname === '/api/admin/world/state') {
          const user = cfg.configured ? sessionUser(req) : null;
          return sendJson(res, 200, {
            ok: true,
            me: user ? { id: user.id, name: user.name } : null,
            version: worldVersion,
            builtinIds: [...BUILTIN_ISLAND_IDS],
            islands: ISLANDS,
            customIslands,
            customFish,
            catalog: catalogDef(),
            rarities: RARITIES,
            fishModels: FISH_MODELS,
            variants: VARIANTS,
            defaultPondFish: DEFAULT_POND_FISH,
            limits: { maxIslands: MAX_ISLANDS, maxFishPerIsland: MAX_FISH_PER_ISLAND },
          });
        }
        // 島の追加・更新（組み込み島は上書き不可。既存の追加島は更新になる）
        if (req.method === 'POST' && url.pathname === '/api/admin/world/islands') {
          const raw = await readRawBody(req, SAVE_BODY_LIMIT);
          let body;
          try { body = JSON.parse(raw); } catch (_) {
            return sendJson(res, 400, { ok: false, error: 'bad json' });
          }
          const defRaw = (body && body.island) || body;
          if (defRaw && BUILTIN_ISLAND_IDS.has(defRaw.id)) {
            return sendJson(res, 409, { ok: false, error: '組み込み島は上書きできない' });
          }
          const isUpdate = !!(defRaw && customIslands.some((i) => i.id === defRaw.id));
          if (!isUpdate && ISLANDS.length >= MAX_ISLANDS) {
            return sendJson(res, 409, { ok: false, error: `島は最大${MAX_ISLANDS}まで` });
          }
          const v = validateIslandDef(defRaw, { excludeId: defRaw && defRaw.id });
          if (v.error) return sendJson(res, 400, { ok: false, error: v.error });
          // 魚名は全島で一意（図鑑が名前キーなため。海・ため池の両方）
          const otherNames = new Set(
            ISLANDS.filter((i) => i.id !== v.def.id)
              .flatMap((i) => i.fish.concat(i.pondFish || []).map((f) => f.name)));
          const dup = v.def.fish.concat(v.def.pondFish || [])
            .find((f) => otherNames.has(f.name));
          if (dup) {
            return sendJson(res, 409, { ok: false, error: `魚の名前が既存と重複してるよ: ${dup.name}` });
          }
          await worldStorePutIsland(cfg, v.def);
          // APIで後付けされた魚（customFish）が今回の定義に取り込まれていたら
          // 二重に数えないよう後付け分から外す（管理画面での編集用）
          const defNames = new Set(v.def.fish.map((f) => f.name));
          const absorbed = (customFish[v.def.id] || [])
            .filter((f) => defNames.has(f.name));
          for (const f of absorbed) await worldStoreDeleteFish(cfg, v.def.id, f.name);
          if (absorbed.length) {
            customFish[v.def.id] = (customFish[v.def.id] || [])
              .filter((f) => !defNames.has(f.name));
          }
          customIslands = customIslands.filter((i) => i.id !== v.def.id).concat([v.def]);
          rebuildWorld();
          broadcastWorld({ type: isUpdate ? 'island-updated' : 'island-added', islandId: v.def.id, name: v.def.name });
          return sendJson(res, 200, { ok: true, island: islandById(v.def.id), version: worldVersion });
        }
        // 魚の追加（既存島へ）
        if (req.method === 'POST' && url.pathname === '/api/admin/world/fish') {
          const raw = await readRawBody(req, SAVE_BODY_LIMIT);
          let body;
          try { body = JSON.parse(raw); } catch (_) {
            return sendJson(res, 400, { ok: false, error: 'bad json' });
          }
          const islandId = body && typeof body.islandId === 'string' ? body.islandId : '';
          const isl = islandById(islandId);
          if (!isl) return sendJson(res, 404, { ok: false, error: 'その島はないよ' });
          if (isl.fish.length >= MAX_FISH_PER_ISLAND) {
            return sendJson(res, 409, { ok: false, error: `魚は1島${MAX_FISH_PER_ISLAND}種まで` });
          }
          const v = validateFishDef(body && body.fish);
          if (v.error) return sendJson(res, 400, { ok: false, error: v.error });
          if (allFishDefs().some((f) => f.name === v.def.name)) {
            return sendJson(res, 409, { ok: false, error: `魚の名前が既存と重複してるよ: ${v.def.name}` });
          }
          await worldStorePutFish(cfg, islandId, v.def);
          (customFish[islandId] = customFish[islandId] || []).push(v.def);
          rebuildWorld();
          broadcastWorld({ type: 'fish-added', islandId, name: v.def.name });
          return sendJson(res, 200, { ok: true, fish: v.def, islandId, version: worldVersion });
        }
        // 島の削除（組み込み島は削除不可）
        const islandDel = /^\/api\/admin\/world\/islands\/([a-z0-9_-]+)$/.exec(url.pathname);
        if (req.method === 'DELETE' && islandDel) {
          const id = islandDel[1];
          if (BUILTIN_ISLAND_IDS.has(id)) {
            return sendJson(res, 403, { ok: false, error: '組み込み島は削除できない' });
          }
          if (!customIslands.some((i) => i.id === id)) {
            return sendJson(res, 404, { ok: false, error: 'その島はないよ' });
          }
          const removed = islandById(id);
          await worldStoreDeleteIsland(cfg, id);
          customIslands = customIslands.filter((i) => i.id !== id);
          delete customFish[id];
          rebuildWorld();
          // その島の陸地にいる人はよりみち島へ戻す（宙に浮かせない）。
          // 船の上の人は海上なのでそのまま操縦を続けられる。
          const home = islandById('home');
          const spot = disembarkPoint(home);
          for (const p of players.values()) {
            if (p.boat || p.riding) continue;
            const hit = islandAt(p.x, p.z);
            if (!hit || hit.island.id === id) {
              if (p.state !== 'idle') setIdle(p);
              p.x = spot.x; p.z = spot.z;
              p.moving = false; p.running = false;
              p.lastMoveAt = Date.now();
              maybeSavePlayerPosition(p, true);
              broadcast('state', publicPlayer(p));
            }
          }
          broadcastWorld({ type: 'island-removed', islandId: id, name: removed ? removed.name : id });
          return sendJson(res, 200, { ok: true, removed: id, version: worldVersion });
        }
        // 魚の削除（追加分のみ。組み込み魚は削除不可）
        if (req.method === 'DELETE' && url.pathname === '/api/admin/world/fish') {
          const raw = await readRawBody(req, BODY_LIMIT);
          let body;
          try { body = JSON.parse(raw); } catch (_) {
            return sendJson(res, 400, { ok: false, error: 'bad json' });
          }
          const islandId = body && typeof body.islandId === 'string' ? body.islandId : '';
          const name = body && typeof body.name === 'string' ? body.name : '';
          const isl = islandById(islandId);
          if (!isl) return sendJson(res, 404, { ok: false, error: 'その島はないよ' });
          const added = customFish[islandId] || [];
          if (!added.some((f) => f.name === name)) {
            const builtin = isl.fish.some((f) => f.name === name);
            return sendJson(res, builtin ? 403 : 404, {
              ok: false,
              error: builtin ? '組み込みの魚は削除できない' : 'その魚はないよ',
            });
          }
          await worldStoreDeleteFish(cfg, islandId, name);
          customFish[islandId] = added.filter((f) => f.name !== name);
          rebuildWorld();
          broadcastWorld({ type: 'fish-removed', islandId, name });
          return sendJson(res, 200, { ok: true, removed: name, islandId, version: worldVersion });
        }
      } catch (err) {
        if (err && err.status === 413) {
          return sendJson(res, 413, { ok: false, error: '定義が大きすぎます' });
        }
        return sendJson(res, 500, { ok: false, error: 'ワールド定義の保存に失敗しました' });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- ゲーム内管理者パネル（管理者セッションのみ） ----
    // ---- 観戦スペース専用管理API（専用キー認証） ----
    if (url.pathname.startsWith('/api/admin/space/')) {
      if (!spaceAdminAuth(req)) {
        return sendJson(res, 403, { ok: false, error: '管理キーが必要です' });
      }
      await ensureWorldLoaded();
      const cfg = authConfig();
      try {
        if (req.method === 'GET' && url.pathname === '/api/admin/space/state') {
          return sendJson(res, 200, {
            ok: true,
            players: spaceAdminPlayers(),
            giantEvent: publicGiantEvent(),
            fish: spaceAdminFishCatalog(),
            variants: VARIANTS.map((v) => v[0]),
          });
        }
        if (req.method === 'GET' && url.pathname === '/api/admin/space/backpack') {
          const target = players.get(url.searchParams.get('playerId'));
          if (!target || !target.discordId) {
            return sendJson(res, 400, { ok: false, error: 'その人はいないよ' });
          }
          const store = walletStore(cfg);
          if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
          const bag = await store.listBag(target.discordId);
          return sendJson(res, 200, {
            ok: true, name: target.name,
            bag: bag.map(publicBagFish), bagMax: BAG_MAX,
          });
        }
        // 島解放状態の診断（管理キー必須）。discordId指定で、入室中で
        // なくてもサーバー統計と各島の解放進捗を確認できる
        if (req.method === 'GET' && url.pathname === '/api/admin/space/unlocks') {
          const discordId = String(url.searchParams.get('discordId') || '');
          if (!/^\d{5,25}$/.test(discordId)) {
            return sendJson(res, 400, { ok: false, error: 'discordIdが必要だよ' });
          }
          const online = [...players.values()]
            .find((q) => q.discordId === discordId && !q.spectator);
          let level = online ? online.level : null;
          if (level === null) {
            const rec = await readAccountSave(discordId).catch(() => null);
            if (rec && rec.save && Number.isFinite(rec.save.level)) {
              level = validLevel(rec.save.level);
            }
          }
          const qLevel = Number(url.searchParams.get('level'));
          if (Number.isFinite(qLevel) && qLevel > 0) level = validLevel(qLevel);
          if (level === null) level = 1;
          const unlocks = online
            ? await refreshPlayerUnlocks(online, { silent: true })
            : await getUnlockState(discordId, level).catch(() => null);
          if (!unlocks) {
            return sendJson(res, 503, {
              ok: false, error: '解放状態を取得できなかった', unlockPending: true,
            });
          }
          return sendJson(res, 200, {
            ok: true, discordId, level,
            name: online ? online.name : null, unlocks,
          });
        }
        const body = await readBody(req);
        // 巨大魚イベントの即時発生／終了（パネル版と同一処理）
        if (req.method === 'POST' && url.pathname === '/api/admin/space/giant-event') {
          if (LUMI_MODE) {
            return sendJson(res, 403, { ok: false, error: 'ルミ版では巨大魚イベントはないよ' });
          }
          if (body && body.action === 'end') {
            if (!endGiantEvent('admin')) {
              return sendJson(res, 409, { ok: false, error: '巨大魚イベントは開催中じゃないよ' });
            }
            return sendJson(res, 200, { ok: true, giantEvent: null });
          }
          if (!body || body.action !== 'start') {
            return sendJson(res, 400, { ok: false, error: 'actionはstartかendだよ' });
          }
          const ev = startGiantEvent(false);
          if (!ev) {
            return sendJson(res, 409, {
              ok: false, error: '巨大魚イベントは既に開催中だよ',
              giantEvent: publicGiantEvent(),
            });
          }
          return sendJson(res, 200, { ok: true, giantEvent: publicGiantEvent() });
        }
        // オート釣りの付与／取り消し（パネル版と同じ永続化・本人通知）
        if (req.method === 'POST' && url.pathname === '/api/admin/space/auto-grant') {
          if (LUMI_MODE) {
            return sendJson(res, 403, { ok: false, error: 'ルミ版ではオート釣りはないよ' });
          }
          const target = players.get(body && body.playerId);
          if (!target || !target.discordId) {
            return sendJson(res, 400, { ok: false, error: 'その人はいないよ' });
          }
          const granted = body.granted === true;
          await saveAutoGrant(target.discordId, granted, 'space-admin');
          for (const q of players.values()) {
            if (q.discordId !== target.discordId) continue;
            q.autoGranted = granted;
            sendTo(q, 'autogrant', { granted });
          }
          return sendJson(res, 200, {
            ok: true, granted, name: target.name,
            players: spaceAdminPlayers(),
          });
        }
        // アイテム付与: kind='fish'（バッグへ直接）／'coins'（台帳経由）
        // エンチャント石はクライアントセーブが正本のため遠隔付与不可。
        if (req.method === 'POST' && url.pathname === '/api/admin/space/grant-item') {
          const target = players.get(body && body.playerId);
          if (!target || !target.discordId) {
            return sendJson(res, 400, { ok: false, error: 'その人はいないよ' });
          }
          const store = walletStore(cfg);
          if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
          if (body.kind === 'fish') {
            const made = adminFishFromSpec(body || {});
            if (made.error) return sendJson(res, 400, { ok: false, error: made.error });
            const count = Math.max(1, Math.min(10, Math.floor(Number(body.count)) || 1));
            const granted = await withWalletLock(target.discordId, async () => {
              const out = [];
              for (let i = 0; i < count; i++) {
                const rec = await store.addBag(target.discordId, { ...made.fish });
                if (!rec) break; // バッグ満杯
                out.push({ ...made.fish, bagId: rec.id, bagged: true });
              }
              return out;
            });
            if (!granted.length) {
              return sendJson(res, 409, { ok: false, error: 'バッグが満杯だよ' });
            }
            return sendJson(res, 200, {
              ok: true, name: target.name, granted,
              grantedCount: granted.length, bagFull: granted.length < count,
            });
          }
          if (body.kind === 'coins') {
            const delta = Math.floor(Number(body.delta));
            const adminCoinCap = LUMI_MODE ? 100000 : 10000000;
            if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > adminCoinCap) {
              return sendJson(res, 400, {
                ok: false,
                error: LUMI_MODE ? '金額が不正だよ（±10万ルミまで）' : '金額が不正だよ（±1000万まで）',
              });
            }
            const txId = validTxId(body.txId)
              || ('space-admin:' + crypto.randomBytes(8).toString('hex'));
            const targetUser = { id: target.discordId, name: target.name };
            const out = await withWalletLock(target.discordId, async () => {
              const fingerprint = 'admin:' + delta;
              const replay = await txReplay(store, txId, target.discordId, {
                kind: 'admin', fingerprint,
                legacyMatch: (tx) => tx.delta === delta,
              });
              if (replay && replay.dup) return { status: 200, data: replay.dup };
              if (replay) return txConflict();
              const before = await walletView(store, targetUser);
              if (before.balance + delta < 0) {
                return {
                  status: 400,
                  data: { ok: false, error: '残高より多くは減らせないよ', balance: before.balance },
                };
              }
              const result = {
                ...before, balance: before.balance + delta,
                pendingDelta: before.pendingDelta + delta, delta, txId,
                _txFingerprint: fingerprint,
              };
              const inserted = await insertLedgerChecked(store, {
                tx_id: txId, discord_id: target.discordId, delta, kind: 'admin',
                detail: '観戦スペース管理', created_at: Date.now(), synced_at: null,
                result_json: JSON.stringify(result),
              });
              if (!inserted) return txConflict();
              return { status: 200, data: publicTxResult(result) };
            });
            return sendJson(res, out.status, { name: target.name, ...out.data });
          }
          return sendJson(res, 400, { ok: false, error: 'kindはfishかcoinsだよ' });
        }
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: 'スペース管理の処理に失敗しました' });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    if (url.pathname.startsWith('/api/admin/panel')) {
      const user = adminPanelUser(req);
      if (!user) {
        return sendJson(res, 403, { ok: false, error: '管理者だけが使える' });
      }
      await ensureWorldLoaded();
      const cfg = authConfig();
      try {
        if (req.method === 'GET' && url.pathname === '/api/admin/panel/state') {
          const p = adminPlayerOf(user);
          return sendJson(res, 200, {
            ok: true,
            joined: !!p,
            level: p ? p.level : null,
            flying: !!(p && p.flying),
            pendingNextFish: (p && p.adminNextFish) || null,
            // オート釣り付与の対象一覧（入室中プレイヤー。Discord IDは出さない）
            players: [...players.values()]
              .filter((q) => !q.spectator)
              .map((q) => ({
                playerId: q.id, name: q.name, level: q.level || 1,
                autoGranted: !!q.autoGranted,
                isSelf: q.discordId === user.id,
              })),
            variants: VARIANTS.map((v) => v[0]),
            giantEvent: publicGiantEvent(),
          });
        }
        const body = await readBody(req);
        // 巨大魚イベントの即時発生／終了（管理者のみ。同時に複数は不可）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/giant-event') {
          if (LUMI_MODE) {
            return sendJson(res, 403, { ok: false, error: 'ルミ版では巨大魚イベントはないよ' });
          }
          if (body && body.action === 'end') {
            if (!endGiantEvent('admin')) {
              return sendJson(res, 409, { ok: false, error: '巨大魚イベントは開催中じゃないよ' });
            }
            return sendJson(res, 200, { ok: true, giantEvent: null });
          }
          const ev = startGiantEvent(false);
          if (!ev) {
            return sendJson(res, 409, {
              ok: false, error: '巨大魚イベントは既に開催中だよ',
              giantEvent: publicGiantEvent(),
            });
          }
          return sendJson(res, 200, { ok: true, giantEvent: publicGiantEvent() });
        }
        // 好きな魚をバッグへ直接入れる（サーバーバッグ記録つきなので
        // そのまま商人に売れる。図鑑記録はクライアント側で付ける）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/grant-fish') {
          const made = adminFishFromSpec(body || {});
          if (made.error) return sendJson(res, 400, { ok: false, error: made.error });
          const store = walletStore(cfg);
          if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
          const count = Math.max(1, Math.min(10, Math.floor(Number(body.count)) || 1));
          const granted = await withWalletLock(user.id, async () => {
            const out = [];
            for (let i = 0; i < count; i++) {
              const rec = await store.addBag(user.id, { ...made.fish });
              if (!rec) break; // バッグ満杯
              out.push({ ...made.fish, bagId: rec.id, bagged: true });
            }
            return out;
          });
          if (!granted.length) {
            return sendJson(res, 409, { ok: false, error: 'バッグが満杯だよ' });
          }
          const view = await walletView(store, user);
          return sendJson(res, 200, {
            ...view, granted, grantedCount: granted.length,
            bagFull: granted.length < count,
          });
        }
        // 次に釣れる魚を固定（実際にキャストして釣る体験用。1回で解除）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/next-fish') {
          const p = adminPlayerOf(user);
          if (!p) return sendJson(res, 409, { ok: false, error: '入室してから使えるよ' });
          if (body && body.clear === true) {
            p.adminNextFish = null;
            return sendJson(res, 200, { ok: true, pendingNextFish: null });
          }
          const made = adminFishFromSpec(body || {});
          if (made.error) return sendJson(res, 400, { ok: false, error: made.error });
          p.adminNextFish = made.spec;
          return sendJson(res, 200, { ok: true, pendingNextFish: made.spec });
        }
        // レベル・XP設定（入室中プレイヤーへ即反映して島のレベル制限判定に
        // 効かせる。セーブへの保存はクライアントのpersist→/api/saveが行う）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/level') {
          if (!Number.isFinite(Number(body && body.level))) {
            return sendJson(res, 400, { ok: false, error: 'レベルが不正だよ' });
          }
          const level = validLevel(body.level);
          const need = xpNeedForLevel(level);
          let xp = Math.floor(Number(body.xp));
          if (!Number.isFinite(xp)) xp = 0;
          xp = Math.max(0, Math.min(need - 1, xp));
          let joined = false;
          for (const q of players.values()) {
            if (q.discordId !== user.id) continue;
            q.level = level;
            joined = true;
            broadcast('state', publicPlayer(q));
          }
          return sendJson(res, 200, { ok: true, level, xp, xpNeed: need, joined });
        }
        // エンチャント石付与（所持数はクライアントのセーブが正本なので、
        // ここでは管理者判定と個数の検証だけして、クライアントが加算して
        // persist→/api/save で保存する）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/stones') {
          if (LUMI_MODE) {
            return sendJson(res, 403, { ok: false, error: 'ルミ版ではエンチャント石はないよ' });
          }
          const count = Math.floor(Number(body && body.count));
          if (!Number.isFinite(count) || count < 1 || count > 999) {
            return sendJson(res, 400, { ok: false, error: '個数が不正だよ（1〜999個）' });
          }
          return sendJson(res, 200, { ok: true, granted: count });
        }
        // オート釣りの付与／剥奪（入室中プレイヤーから選ぶ。自分も可）。
        // 永続化し、対象本人へ即時通知する（剥奪で実行中オートは止まる）。
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/auto-grant') {
          if (LUMI_MODE) {
            return sendJson(res, 403, { ok: false, error: 'ルミ版ではオート釣りはないよ' });
          }
          const target = players.get(body && body.playerId);
          if (!target || !target.discordId) {
            return sendJson(res, 400, { ok: false, error: 'その人はいないよ' });
          }
          const granted = body.granted === true;
          await saveAutoGrant(target.discordId, granted, user.id);
          for (const q of players.values()) {
            if (q.discordId !== target.discordId) continue;
            q.autoGranted = granted;
            sendTo(q, 'autogrant', { granted });
          }
          return sendJson(res, 200, {
            ok: true, granted, name: target.name,
            players: [...players.values()]
              .filter((q) => !q.spectator)
              .map((q) => ({
                playerId: q.id, name: q.name, level: q.level || 1,
                autoGranted: !!q.autoGranted,
                isSelf: q.discordId === user.id,
              })),
          });
        }
        // コイン付与・没収（台帳経由でDiscordコインへ同期される）
        if (req.method === 'POST' && url.pathname === '/api/admin/panel/coins') {
          const delta = Math.floor(Number(body && body.delta));
          const adminCoinCap = LUMI_MODE ? 100000 : 10000000;
          if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > adminCoinCap) {
            return sendJson(res, 400, {
              ok: false,
              error: LUMI_MODE ? '金額が不正だよ（±10万ルミまで）' : '金額が不正だよ（±1000万まで）',
            });
          }
          const store = walletStore(cfg);
          if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
          const txId = validTxId(body.txId)
            || ('admin:' + crypto.randomBytes(8).toString('hex'));
          const out = await withWalletLock(user.id, async () => {
            const fingerprint = 'admin:' + delta;
            const replay = await txReplay(store, txId, user.id, {
              kind: 'admin', fingerprint,
              legacyMatch: (tx) => tx.delta === delta,
            });
            if (replay && replay.dup) return { status: 200, data: replay.dup };
            if (replay) return txConflict();
            const before = await walletView(store, user);
            if (before.balance + delta < 0) {
              return {
                status: 400,
                data: { ok: false, error: '残高より多くは減らせないよ', balance: before.balance },
              };
            }
            const result = {
              ...before, balance: before.balance + delta,
              pendingDelta: before.pendingDelta + delta, delta, txId,
              _txFingerprint: fingerprint,
            };
            const inserted = await insertLedgerChecked(store, {
              tx_id: txId, discord_id: user.id, delta, kind: 'admin',
              detail: '管理者パネル', created_at: Date.now(), synced_at: null,
              result_json: JSON.stringify(result),
            });
            if (!inserted) return txConflict();
            return { status: 200, data: publicTxResult(result) };
          });
          return sendJson(res, out.status, out.data);
        }
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: '管理者パネルの処理に失敗しました' });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- コイン統一（財布・売却・購入・Bot同期） ----
    if (url.pathname.startsWith('/api/wallet') || url.pathname.startsWith('/api/coin-sync')
        || url.pathname.startsWith('/api/quests') || url.pathname.startsWith('/api/gifts')
        || url.pathname.startsWith('/api/progress')
        || url.pathname.startsWith('/api/orders')) {
      const cfg = authConfig();
      const store = walletStore(cfg);
      if (url.pathname.startsWith('/api/coin-sync')) {
        const auth = coinSyncAuth(req);
        if (auth === 'unconfigured') {
          return sendJson(res, 503, { ok: false, error: CURRENCY_NAME + '同期は未設定です' });
        }
        if (auth !== 'ok') return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
        try {
          if (req.method === 'GET' && url.pathname === '/api/coin-sync/pending') {
            const { entries, wallets } = await store.syncPending(500);
            return sendJson(res, 200, {
              ok: true,
              entries: entries.map((e) => ({
                txId: e.tx_id, discordId: e.discord_id, delta: e.delta,
                kind: e.kind, detail: e.detail, at: e.created_at,
              })),
              wallets,
            });
          }
          if (req.method === 'POST' && url.pathname === '/api/coin-sync/confirm') {
            const raw = await readRawBody(req, 256 * 1024);
            let body;
            try { body = JSON.parse(raw); } catch (_) {
              return sendJson(res, 400, { ok: false, error: 'bad json' });
            }
            const users = (Array.isArray(body.users) ? body.users : [])
              .slice(0, 200)
              .filter((u) => u && /^\d{5,25}$/.test(String(u.id || ''))
                && Number.isFinite(Number(u.balance)))
              .map((u) => ({
                id: String(u.id),
                name: sanitizeText(u.name, 32) || null,
                balance: Math.max(0, Math.floor(Number(u.balance))),
                balanceText: sanitizeText(u.balanceText, 40) || null,
              }));
            const ackTxIds = (Array.isArray(body.ackTxIds) ? body.ackTxIds : [])
              .slice(0, 1000)
              .filter((x) => typeof x === 'string' && x.length <= 80);
            await store.syncConfirm(users, ackTxIds);
            return sendJson(res, 200, { ok: true, users: users.length, acked: ackTxIds.length });
          }
        } catch (_) {
          return sendJson(res, 500, { ok: false, error: '同期に失敗しました' });
        }
        return sendJson(res, 404, { ok: false, error: 'not found' });
      }
      // /api/wallet* はログイン必須（ルミ版は w2 セッションだけ）
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
      if (lumiAccessDenied(user)) {
        return sendJson(res, 403, { ok: false, error: LUMI_W2_ERROR, code: 'w2_required' });
      }
      // スペクテーター中・船の上（運転/同乗）は売却・購入不可（サーバーでも拒否）
      const tradePath = ['/api/wallet/sell', '/api/wallet/buy',
        '/api/wallet/appraise', '/api/quests/accept', '/api/quests/claim',
        '/api/orders/deliver']
        .includes(url.pathname);
      if (tradePath
          && [...players.values()].some((q) => q.discordId === user.id && q.spectator)) {
        return sendJson(res, 409, { ok: false, error: 'スペクテーター中は売買できない' });
      }
      if (tradePath
          && [...players.values()].some((q) => q.discordId === user.id && (q.boat || q.riding))) {
        return sendJson(res, 409, { ok: false, error: '船の上では売買できない' });
      }
      // 未解放島ではショップ利用（売却・購入・鑑定・クエスト）不可
      if (tradePath) {
        const trader = [...players.values()]
          .find((q) => q.discordId === user.id && !q.spectator);
        const traderHit = trader ? islandAt(trader.x, trader.z) : null;
        if (trader && traderHit && traderHit.island.unlock) {
          const result = await ensureIslandUnlocked(trader, traderHit.island.id);
          if (!result.unlocked) {
            return sendJson(res, 409, islandLockedData(traderHit.island, result));
          }
        }
      }
      if (!store) return sendJson(res, 503, { ok: false, error: '財布が使えません' });
      try {
        if (req.method === 'GET' && url.pathname === '/api/wallet') {
          return sendJson(res, 200, await walletView(store, user));
        }
        if (req.method === 'POST' && url.pathname === '/api/wallet/init') {
          const raw = await readRawBody(req, SAVE_BODY_LIMIT);
          let body;
          try { body = JSON.parse(raw); } catch (_) {
            return sendJson(res, 400, { ok: false, error: 'bad json' });
          }
          const out = await walletInit(store, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/wallet/sell') {
          const body = await readBody(req);
          const out = await walletSell(store, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/wallet/buy') {
          const body = await readBody(req);
          // 販売島・レベルの判定は入室中プレイヤーの現在位置とレベルで行う
          const buyer = [...players.values()]
            .find((q) => q.discordId === user.id && !q.spectator);
          const hit = buyer ? islandAt(buyer.x, buyer.z) : null;
          const ctx = buyer && hit
            ? { islandId: hit.island.id, level: buyer.level, userId: user.id } : null;
          const out = await walletBuy(store, user, body || {}, ctx);
          return sendJson(res, out.status, out.data);
        }
        // 鑑定・保存ロック
        if (req.method === 'POST' && url.pathname === '/api/wallet/appraise') {
          const body = await readBody(req);
          const out = await walletAppraise(store, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/wallet/lock') {
          const body = await readBody(req);
          const out = await walletSetLock(store, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        // クエスト・贈り物
        const fs2 = featureStore(cfg);
        if (!fs2) return sendJson(res, 503, { ok: false, error: 'クエストが使えません' });
        const myCtx = () => {
          const me = [...players.values()]
            .find((q) => q.discordId === user.id && !q.spectator);
          const hit = me ? islandAt(me.x, me.z) : null;
          return me && hit && hit.island.id !== DEEP_ISLAND.id
            && hit.island.id !== ABYSS_ISLAND.id
            ? { islandId: hit.island.id, level: me.level } : null;
        };
        if (req.method === 'GET' && url.pathname === '/api/quests') {
          const quests = await fs2.listQuests(user.id);
          return sendJson(res, 200, {
            ok: true, quests: quests.map(publicQuest), max: QUEST_MAX_ACTIVE,
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/quests/accept') {
          const body = await readBody(req);
          const ctx = myCtx();
          if (!ctx) return sendJson(res, 409, { ok: false, error: '島にいるときに依頼を受けよう' });
          const out = await questAccept(store, fs2, user, body || {}, ctx);
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/quests/claim') {
          const body = await readBody(req);
          if (!myCtx()) return sendJson(res, 409, { ok: false, error: '島の商人・住人に報告しよう' });
          const out = await questClaim(store, fs2, user, body || {});
          if (out.status === 200) {
            const me = [...players.values()]
              .find((q) => q.discordId === user.id && !q.spectator);
            if (me) await refreshPlayerUnlocks(me).catch(() => {});
          }
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/quests/abandon') {
          const body = await readBody(req);
          const out = await questAbandon(fs2, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'GET' && url.pathname === '/api/gifts') {
          const gifts = await fs2.listGifts(user.id);
          return sendJson(res, 200, { ok: true, gifts: gifts.map(publicGift) });
        }
        if (req.method === 'GET' && url.pathname === '/api/gifts/search') {
          const q = sanitizeText(url.searchParams.get('q') || '', 32);
          if (!q) return sendJson(res, 200, { ok: true, accounts: [] });
          const accounts = await fs2.searchAccounts(q, user.id);
          return sendJson(res, 200, { ok: true, accounts });
        }
        if (req.method === 'POST' && url.pathname === '/api/gifts/send') {
          const body = await readBody(req);
          const out = await giftSend(store, fs2, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/gifts/claim') {
          const body = await readBody(req);
          const out = await giftClaim(store, fs2, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        // 実績・図鑑報酬・注文・熟練度・週間ランキング（開いたときだけ取得）
        if (req.method === 'GET' && url.pathname === '/api/progress') {
          const withRanking = url.searchParams.get('ranking') === '1';
          return sendJson(res, 200,
            await progressView(cfg, user, withRanking));
        }
        if (req.method === 'POST' && url.pathname === '/api/progress/claim') {
          const body = await readBody(req);
          const out = await progressClaim(store, cfg, user, body || {});
          return sendJson(res, out.status, out.data);
        }
        if (req.method === 'POST' && url.pathname === '/api/orders/deliver') {
          const body = await readBody(req);
          if (!myCtx()) {
            return sendJson(res, 409, { ok: false, error: '島の商人の近くで納品しよう' });
          }
          const out = await orderDeliver(store, cfg, user, body || {});
          return sendJson(res, out.status, out.data);
        }
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: '財布の処理に失敗しました' });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      const p = authPlayer({
        playerId: url.searchParams.get('playerId'),
        token: url.searchParams.get('token'),
      });
      if (!p) {
        const rec = kickedRecord({
          playerId: url.searchParams.get('playerId'),
          token: url.searchParams.get('token'),
        });
        if (rec) return sendKicked(res, rec);
        return sendJson(res, 401, { ok: false, error: 'unknown player' });
      }
      if (p.sse) { try { p.sse.end(); } catch (_) {} }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      p.sse = res;
      p.lastSeen = Date.now();
      sendTo(p, 'snapshot', {
        you: p.id,
        world: worldDef(),
        // スペクテーターは本人以外に見せない
        players: [...players.values()]
          .filter((q) => !q.spectator || q.id === p.id).map(publicPlayer),
        feed, chat: chatLog, count: visibleCount(),
        giantEvent: publicGiantEvent(),
        // 解放状態（未取得ならnull＝判定保留。取得完了時は
        // unlock_state イベントで後から届く）
        unlocks: p.unlockState || null,
      });
      req.on('close', () => {
        if (p.sse === res) p.sse = null;
        // lastSeenは更新しない。タブを閉じた場合はheartbeatも止まるため、
        // 最後のheartbeatから約10秒で掃除される。ページが生きていれば
        // heartbeatが続き、クライアントがSSEを張り直すので消えない。
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/join') {
      await ensureWorldLoaded();
      const body = await readBody(req);
      // 認証設定済み環境ではログイン必須。名前はクライアント申告を使わず
      // セッションのDiscord表示名で固定する（改変クライアントでの迂回防止）。
      const cfg = authConfig();
      const session = cfg.configured ? sessionUser(req) : null;
      if (cfg.configured && !session) {
        return sendJson(res, 401, { ok: false, error: 'Discordログインが必要です' });
      }
      // ルミ版は w2 セッションだけ入室可（OAuthログインだけでは不可）
      if (lumiAccessDenied(session)) {
        return sendJson(res, 403, { ok: false, error: LUMI_W2_ERROR, code: 'w2_required' });
      }
      // 同じDiscordアカウントの既存プレイヤー（別端末・別タブ）は
      // 新規入室で置き換えて切断する。同一人物が2体表示されるのを防ぐ。
      const olds = session
        ? [...players.values()].filter((q) => q.discordId === session.id)
        : [];
      if (visibleCount() - olds.filter((q) => !q.spectator).length >= MAX_PLAYERS) {
        return sendJson(res, 503, { ok: false, error: '桟橋がいっぱいです（30人まで）' });
      }
      // 最後に辞めた場所から開始する。別端末入室で旧プレイヤーがいる場合は
      // その現在位置（船の上なら最寄りの船着き場）を引き継ぐのが最も正確。
      let restored = null;
      if (session && olds.length) {
        restored = validateSavedPosition(safePlayerPosition(olds[0]));
      }
      // 同じ画面からの明示的な再入室（再読み込み・自動再接続）は、
      // 旧プレイヤーのID＋トークン申告が一致すれば「別端末」扱いにせず
      // 静かに置き換える。kicked記録を残すと、遅れて届いた旧ID宛の
      // heartbeat応答（409）で新しい画面まで入室パネルへ戻ってしまう。
      const prevId = typeof body.prevPlayerId === 'string' ? body.prevPlayerId : '';
      const prevToken = typeof body.prevToken === 'string' ? body.prevToken : '';
      for (const old of olds) {
        if (prevId && old.id === prevId && prevToken && old.token === prevToken) {
          kickedPlayers.delete(old.id);
          removePlayer(old, false, true);
        } else {
          kickPlayer(old);
        }
      }
      // 位置・レベル・オート付与は互いに独立なので並列に読む。
      // 直列だとDBが遅いときにクライアント側タイムアウトを超えて
      // 「入室に失敗しました」表示になる（サーバーでは入室完了済みで
      // 本人だけ入れない幽霊状態になる）。
      const loadJoinLevel = async () => {
        let lv = validLevel(body.level);
        if (session && cfg.configured) {
          try {
            await ensureAccountsTable(cfg);
            const out = await tursoExec(cfg,
              'SELECT save_json FROM fishing_accounts WHERE discord_id = ?',
              [session.id]);
            const row = out.rows[0];
            if (row && row[0]) {
              const saved = JSON.parse(row[0]);
              if (saved && Number.isFinite(saved.level)) lv = validLevel(saved.level);
            }
          } catch (_) { /* DB障害時は申告値で続行 */ }
        }
        return lv;
      };
      const [savedPos, joinLevel, autoGranted] = await Promise.all([
        (session && !restored) ? loadPosition(session.id) : Promise.resolve(null),
        loadJoinLevel(),
        session ? loadAutoGrant(session.id) : Promise.resolve(false),
      ]);
      if (session && !restored) restored = validateSavedPosition(savedPos);
      let name = session
        ? (sanitizeText(session.name, 32) || 'ゲスト')
        : sanitizeText(body.name, 12);
      if (!name) name = 'ゲスト' + Math.floor(100 + Math.random() * 900);
      const used = new Set([...players.values()].map((q) => q.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[Math.floor(Math.random() * COLORS.length)];
      // 保存位置があればそこから。なければ広場の空いている場所
      // （海と桟橋が見える位置、海向き）に立たせる
      let x = 0, z = 25.5 * LAYOUT_K, rotY = 0, spawnIsland = 'home';
      if (restored) {
        x = restored.x; z = restored.z; rotY = restored.rotY;
        spawnIsland = restored.island;
      } else {
        for (let i = 0; i < 40; i++) {
          const cx = Math.round((Math.random() * 60 - 30) * LAYOUT_K * 10) / 10;
          const cz = Math.round((21 + Math.random() * 12) * LAYOUT_K * 10) / 10;
          x = cx; z = cz;
          // 村の建物など障害物の中にはスポーンさせない（閉じ込め防止）
          if (insideObstacle(cx, cz) || inPond(cx, cz)) continue;
          if ([...players.values()].every((q) => Math.hypot(q.x - cx, q.z - cz) > 1.8)) break;
        }
      }
      // 初期スポーン・復元位置が障害物の中なら近くの安全な場所へ寄せる
      // （建物の内側では押し出しだけでは外へ出られないことがある）
      {
        const safe = findSafeSpotNear(x, z);
        if (safe) { x = safe.x; z = safe.z; }
      }
      const p = {
        id: crypto.randomBytes(6).toString('hex'),
        token: crypto.randomBytes(16).toString('hex'),
        // Discord IDは同一アカウントの二重入室防止用。publicPlayerには
        // 含めないので、snapshot等の配信でクライアントへは公開されない。
        discordId: session ? session.id : null,
        name, color, x, z, rotY, moving: false, running: false,
        state: 'idle', fish: null, bobber: null,
        rodId: validRodId(body.rodId), level: joinLevel, shakeCount: 0,
        enchantLevel: LUMI_MODE ? 0 : validEnchantLevel(body.enchantLevel),
        boatId: usableBoatId(session ? session.id : null, body.boatId), boat: null, riding: null, spectator: false,
        autoGranted, castAuto: false,
        flying: false, flyY: 0,
        biteAt: 0, hookAt: 0, sse: null, lastSeen: Date.now(),
        lastMoveAt: Date.now(), rate: {},
        lastSavedPos: restored, lastPosSaveAt: restored ? Date.now() : 0,
        biteTimer: null, escapeTimer: null, reelTimer: null,
      };
      players.set(p.id, p);
      // 解放状態の取得が遅くても入室自体は止めない（3.5秒で打ち切り。
      // 取得は裏で続き、完了したらSSE unlock_state で画面へ送る。
      // クライアントも入室後に再取得＋失敗時はリトライする。
      // 未取得の間は「判定保留」で、未解放扱いにはしない）
      await Promise.race([
        refreshPlayerUnlocks(p, { silent: true }).catch(() => {}),
        new Promise((r) => setTimeout(r, 3500)),
      ]);
      {
        const spawnHit = islandAt(p.x, p.z);
        // 解放状態が未取得（タイムアウト）のときは復元位置を維持する。
        // 未解放島での釣り・ショップはサーバー側で別途拒否される。
        if (spawnHit && spawnHit.island.unlock && p.unlockState
            && !isIslandUnlockedCached(p, spawnHit.island.id)) {
          const home = islandById('home');
          const spot = plazaPoint(home);
          p.x = spot.x; p.z = spot.z; p.rotY = 0;
          spawnIsland = 'home';
          restored = null;
          p.lastSavedPos = null;
          maybeSavePlayerPosition(p, true);
        }
      }
      broadcast('join', { player: publicPlayer(p), count: visibleCount() });
      return sendJson(res, 200, {
        ok: true, playerId: p.id, token: p.token, name: p.name, color: p.color,
        x: p.x, z: p.z, rotY: p.rotY, rodId: p.rodId, level: p.level,
        boatId: p.boatId, island: spawnIsland,
        restored: !!restored,
        worldVersion,
        isAdmin: p.discordId === ADMIN_DISCORD_ID,
        autoGranted: !!p.autoGranted,
        unlocks: p.unlockState || null,
        giantEvent: publicGiantEvent(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      const body = await readBody(req);
      const p = authPlayer(body);
      if (!p) {
        const rec = kickedRecord(body);
        if (rec) return sendKicked(res, rec);
        return sendJson(res, 401, { ok: false, error: 'unknown player' });
      }
      p.lastSeen = Date.now();
      const type = body.type;
      // ルミ版で無効な機能はサーバー側でも拒否する
      if (LUMI_MODE && ['portal', 'boat_launch', 'boat_move', 'boat_board',
        'boat_leave', 'dive', 'dive_abyss', 'surface', 'enchant',
        'hold_stone', 'give_stone'].includes(type)) {
        return sendJson(res, 403, { ok: false, error: 'ルミ版では使えないよ' });
      }

      if (type === 'heartbeat') {
        // 現在いるプレイヤーのID一覧を返し、クライアントが定期照合して
        // leaveイベントを取りこぼした幽霊アバターを消せるようにする。
        // スペクテーターは他者から見えないので一覧に含めない。
        return sendJson(res, 200, {
          ok: true,
          count: visibleCount(),
          ids: [...players.values()].filter((q) => !q.spectator).map((q) => q.id),
          autoGranted: !!p.autoGranted,
        });
      }

      if (type === 'leave') {
        removePlayer(p);
        return sendJson(res, 200, { ok: true });
      }

      if (type === 'spectator') {
        // 管理者専用。判定はセッション由来のdiscordIdのみ（申告は信用しない）
        if (body.on === true) {
          if (p.discordId !== ADMIN_DISCORD_ID) {
            return sendJson(res, 403, { ok: false, error: '管理者だけが使える' });
          }
          if (p.state !== 'idle' || p.boat || p.riding) {
            return sendJson(res, 409, { ok: false, error: '釣り・船の上ではスペクテーターになれない' });
          }
          if (p.flying) {
            return sendJson(res, 409, { ok: false, error: 'Fly中はスペクテーターになれない（先にFlyをOFFにしてね）' });
          }
          if (!p.spectator) {
            maybeSavePlayerPosition(p, true); // 飛行前の通常位置を保存
            p.spectator = true;
            p.holding = null;
            p.moving = false;
            p.running = false;
            // 他者からは退室したように見せる（通知は出さない）
            broadcastOthers(p, 'leave', {
              id: p.id, name: p.name, count: visibleCount(), replaced: true,
            });
          }
          return sendJson(res, 200, { ok: true, spectator: true, count: visibleCount() });
        }
        if (p.spectator) {
          p.spectator = false;
          p.lastMoveAt = Date.now();
          maybeSavePlayerPosition(p, true);
          broadcast('join', { player: publicPlayer(p), count: visibleCount(), silent: true });
        }
        return sendJson(res, 200, { ok: true, spectator: false, count: visibleCount() });
      }

      // 管理者Fly（管理者パネル）。スペクテーターと違い姿が見えたまま飛べる。
      // 判定はセッション由来のdiscordIdのみ。OFFで地面（歩行範囲内）へ戻る。
      if (type === 'fly') {
        if (p.discordId !== ADMIN_DISCORD_ID) {
          return sendJson(res, 403, { ok: false, error: '管理者だけが使える' });
        }
        if (body.on === true) {
          if (p.spectator) {
            return sendJson(res, 409, { ok: false, error: 'スペクテーター中はFlyできない' });
          }
          if (p.state !== 'idle' || p.boat || p.riding) {
            return sendJson(res, 409, { ok: false, error: '釣り・船の上ではFlyできない' });
          }
          if (!p.flying) {
            p.flying = true;
            p.flyY = 1.6; // 少し浮いて開始
            p.moving = false; p.running = false;
            p.lastMoveAt = Date.now();
            broadcast('state', publicPlayer(p));
          }
          return sendJson(res, 200, {
            ok: true, flying: true, x: p.x, z: p.z, flyY: p.flyY, rotY: p.rotY,
          });
        }
        if (p.flying) {
          p.flying = false;
          p.flyY = 0;
          // 海上など歩行範囲外でOFFにしたら最寄りの歩行範囲へ寄せて着地する
          let spot = clampToWalkArea(p.x, p.z);
          spot = pushOutObstacles(spot.x, spot.z);
          spot = clampToWalkArea(spot.x, spot.z);
          if (inPond(spot.x, spot.z) || !inWalkArea(spot.x, spot.z)) {
            const hit = islandAt(spot.x, spot.z);
            const isl = (hit && hit.island) || islandById('home');
            if (isl) spot = plazaPoint(isl);
          }
          p.x = Math.round(spot.x * 100) / 100;
          p.z = Math.round(spot.z * 100) / 100;
          p.moving = false; p.running = false;
          p.lastMoveAt = Date.now();
          maybeSavePlayerPosition(p, true);
          broadcast('state', publicPlayer(p));
        }
        return sendJson(res, 200, {
          ok: true, flying: false, x: p.x, z: p.z, flyY: 0, rotY: p.rotY,
        });
      }

      // 管理者TP（管理者パネル）。島の広場、または他プレイヤーの近くへ移動。
      // 位置は他プレイヤーへ配信し、位置保存にも反映する（島TP時）。
      if (type === 'teleport') {
        if (p.discordId !== ADMIN_DISCORD_ID) {
          return sendJson(res, 403, { ok: false, error: '管理者だけが使える' });
        }
        if (p.spectator) {
          return sendJson(res, 409, { ok: false, error: 'スペクテーター中はTPできない' });
        }
        if (p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: '釣り・船の上ではTPできない' });
        }
        let dest = null;
        let destIsland = null;
        if (typeof body.islandId === 'string' && body.islandId) {
          const isl = islandById(body.islandId);
          if (!isl || isl.id === DEEP_ISLAND.id) {
            return sendJson(res, 400, { ok: false, error: 'その島はないよ' });
          }
          dest = plazaPoint(isl);
          destIsland = isl.id;
        } else if (typeof body.targetPlayerId === 'string' && body.targetPlayerId) {
          // 自分のplayerId（actionの宛先）と衝突しないよう targetPlayerId
          const target = players.get(body.targetPlayerId);
          if (!target || target.id === p.id || target.spectator) {
            return sendJson(res, 400, { ok: false, error: 'その人はいないよ' });
          }
          dest = { x: target.x + 1.8, z: target.z };
          if (p.flying) {
            // Fly中は相手の高さに合わせる（船の上の人へも行ける）
            p.flyY = Math.max(p.flyY || 0, target.flying ? (target.flyY || 0) : 0, 1.6);
          } else if (!inWalkArea(dest.x, dest.z) || inPond(dest.x, dest.z)) {
            return sendJson(res, 409, {
              ok: false,
              error: 'その人は島の上にいないよ（Fly中ならTPできる）',
            });
          } else {
            dest = pushOutObstacles(dest.x, dest.z);
            dest = clampToWalkArea(dest.x, dest.z);
          }
          const hit = islandAt(dest.x, dest.z);
          destIsland = hit ? hit.island.id : null;
        } else {
          return sendJson(res, 400, { ok: false, error: '行き先が指定されていないよ' });
        }
        p.x = Math.round(dest.x * 100) / 100;
        p.z = Math.round(dest.z * 100) / 100;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        maybeSavePlayerPosition(p, true);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, island: destIsland, x: p.x, z: p.z,
          flying: !!p.flying, flyY: p.flying ? p.flyY : 0, rotY: p.rotY,
        });
      }

      if (type === 'move') {
        if (p.spectator) return sendJson(res, 200, { ok: true, spectator: true });
        // 船の上では歩行moveを受け付けない（運転手はboat_move、同乗者は追従のみ）
        if (p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: '船の上では歩けない', onBoat: true });
        }
        const x = Number(body.x);
        const z = Number(body.z);
        const rotY = Number(body.rotY);
        if (!Number.isFinite(x) || !Number.isFinite(z)) {
          return sendJson(res, 400, { ok: false, error: 'bad position' });
        }
        if (p.state !== 'idle') {
          return sendJson(res, 409, { ok: false, error: 'fishing' });
        }
        if (!rateOk(p, 'move', 40)) {
          return sendJson(res, 200, {
            ok: true, dropped: true, x: p.x, z: p.z,
            y: Math.round((terrainHeightAt(p.x, p.z) + (p.flying ? (p.flyY || 0) : 0)) * 100) / 100,
            flying: !!p.flying, flyY: p.flying ? p.flyY : 0, rotY: p.rotY,
          });
        }
        const now = Date.now();
        // dt上限は2秒。クライアントは移動送信の応答を待ってから次を送るため、
        // 回線・Renderの遅延で送信間隔が伸びると、旧上限0.35秒では正常な
        // 移動でも距離が切り捨てられ、位置が定期的に巻き戻っていた
        // （ラバーバンディング）。速度上限自体は維持するので、経過時間に
        // 比例した分しか進めず、テレポート防止はそのまま効く。
        const dt = Math.max(0.05, Math.min(2.0, (now - p.lastMoveAt) / 1000));
        if (p.flying) {
          // Fly中：歩行範囲・障害物・斜面は無視できるが、水平速度・
          // 上昇速度・浮上高さ・ワールド境界はサーバーで上限を掛ける
          const tx = Math.max(FLY_BOUNDS.minX, Math.min(FLY_BOUNDS.maxX, x));
          const tz = Math.max(FLY_BOUNDS.minZ, Math.min(FLY_BOUNDS.maxZ, z));
          let fdx = tx - p.x;
          let fdz = tz - p.z;
          const fdist = Math.hypot(fdx, fdz);
          const fMax = FLY_MAX_SPEED * dt + 1.2;
          if (fdist > fMax) { fdx *= fMax / fdist; fdz *= fMax / fdist; }
          p.x = Math.round((p.x + fdx) * 100) / 100;
          p.z = Math.round((p.z + fdz) * 100) / 100;
          const wantY = Number(body.y);
          if (Number.isFinite(wantY)) {
            const clampedY = Math.max(0, Math.min(FLY_MAX_Y, wantY));
            const maxRise = FLY_MAX_RISE * dt + 0.5;
            const dy = Math.max(-maxRise, Math.min(maxRise, clampedY - (p.flyY || 0)));
            p.flyY = Math.round(((p.flyY || 0) + dy) * 100) / 100;
          }
          if (Number.isFinite(rotY)) {
            p.rotY = Math.round(normalizeAngle(rotY) * 1000) / 1000;
          }
          if (body.rodId !== undefined) p.rodId = validRodId(body.rodId);
          if (body.level !== undefined) p.level = validLevel(body.level);
          if (body.boatId !== undefined) p.boatId = usableBoatId(p.discordId, body.boatId);
          if (body.enchantLevel !== undefined) p.enchantLevel = validEnchantLevel(body.enchantLevel);
          p.moving = body.moving === true;
          p.running = body.running === true && p.moving;
          p.lastMoveAt = now;
          const flyYNow = Math.round((terrainHeightAt(p.x, p.z) + p.flyY) * 100) / 100;
          broadcast('move', {
            id: p.id, x: p.x, z: p.z, y: flyYNow, rotY: p.rotY,
            moving: p.moving, running: p.running, rodId: p.rodId, level: p.level,
            enchantLevel: p.enchantLevel || 0,
            boatId: p.boatId, boat: null, riding: null,
            flying: true, flyY: p.flyY,
          });
          return sendJson(res, 200, {
            ok: true, x: p.x, z: p.z, y: flyYNow, rotY: p.rotY,
            flying: true, flyY: p.flyY,
          });
        }
        // 歩行可能範囲へクランプし、最大速度でテレポートを防ぐ。
        // 障害物（木・ベンチ・屋台等）には押し戻し判定を適用する。
        const target = clampToWalkArea(x, z);
        let dx = target.x - p.x;
        let dz = target.z - p.z;
        const dist = Math.hypot(dx, dz);
        const maxDist = MAX_MOVE_SPEED * dt + 0.9;
        if (dist > maxDist) {
          dx *= maxDist / dist;
          dz *= maxDist / dist;
        }
        let next = resolveWalkMove({ x: p.x, z: p.z }, { x: p.x + dx, z: p.z + dz });
        // 深海・水中ゾーンへは専用の渦から潜る以外入らせない。
        // 位置申告でゾーン内へ寄せられても、元いた場所へ戻す
        // （管理者TP・Flyは確認用に別経路で残す）。
        if ((!inAbyssZone(p.x, p.z) && inAbyssZone(next.x, next.z))
            || (!inDeepZone(p.x, p.z) && inDeepZone(next.x, next.z))) {
          next = { x: p.x, z: p.z };
        }
        p.x = Math.round(next.x * 100) / 100;
        p.z = Math.round(next.z * 100) / 100;
        if (Number.isFinite(rotY)) {
          p.rotY = Math.round(normalizeAngle(rotY) * 1000) / 1000;
        }
        if (body.rodId !== undefined) p.rodId = validRodId(body.rodId);
        if (body.level !== undefined) p.level = validLevel(body.level);
        if (body.boatId !== undefined) p.boatId = usableBoatId(p.discordId, body.boatId);
        if (body.enchantLevel !== undefined) p.enchantLevel = validEnchantLevel(body.enchantLevel);
        if (body.bagCount !== undefined) {
          const n = Math.floor(Number(body.bagCount));
          if (Number.isFinite(n)) p.bagCount = Math.max(0, Math.min(BAG_MAX, n));
        }
        p.moving = body.moving === true;
        p.running = body.running === true && p.moving;
        p.lastMoveAt = now;
        broadcast('move', {
          id: p.id, x: p.x, z: p.z,
          y: Math.round(terrainHeightAt(p.x, p.z) * 100) / 100, rotY: p.rotY,
          moving: p.moving, running: p.running, rodId: p.rodId, level: p.level,
          enchantLevel: p.enchantLevel || 0,
          boatId: p.boatId, boat: null, riding: null,
          flying: false, flyY: 0,
        });
        return sendJson(res, 200, {
          ok: true, x: p.x, z: p.z,
          y: Math.round(terrainHeightAt(p.x, p.z) * 100) / 100, rotY: p.rotY,
          flying: false, flyY: 0,
        });
      }

      // 広場に戻る（ハマったときの脱出用。現在の島の広場中央へワープ）。
      // 釣り中・船上・スペクテーター中は不可。島をまたぐ移動には使えず、
      // 連打で移動手段として悪用できないよう10秒に1回まで。
      if (type === 'return_to_plaza') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は使えない' });
        if (p.state !== 'idle') return sendJson(res, 409, { ok: false, error: '釣りの最中は使えない' });
        if (p.boat || p.riding) return sendJson(res, 409, { ok: false, error: '船の上では使えない' });
        const hit = islandAt(p.x, p.z);
        if (!hit) return sendJson(res, 409, { ok: false, error: '島の上にいるときだけ使える' });
        if (!rateOk(p, 'return_to_plaza', 10000)) {
          return sendJson(res, 429, { ok: false, error: '少し待ってからもう一度どうぞ' });
        }
        const spot = plazaPoint(hit.island);
        p.x = spot.x; p.z = spot.z;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        maybeSavePlayerPosition(p, true);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, island: hit.island.id, x: p.x, z: p.z,
          y: Math.round(terrainHeightAt(p.x, p.z) * 100) / 100, rotY: p.rotY,
        });
      }

      // 船を出す（船着き場で自分の船に乗り込む。操縦はboat_move）
      // ポータル移動（よりみち島広場⇔解放済みポータル島、ポータル島同士も可）。
      // 未解放島へはポータルでも行けない。判定はサーバー記録（管理者も同じ）。
      if (type === 'portal') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中はポータルを使えない' });
        if (p.flying) return sendJson(res, 409, { ok: false, error: 'Fly中はポータルを使えない（先にFlyをOFFにしてね）' });
        if (p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまはポータルを使えない' });
        }
        const hereHit = islandAt(p.x, p.z);
        const here = hereHit && hereHit.island;
        if (!here || !hasPortal(here)) {
          return sendJson(res, 409, { ok: false, error: 'ポータルの近くへ行こう（よりみち島の広場）' });
        }
        const pp = portalPoint(here);
        if (Math.hypot(p.x - pp.x, p.z - pp.z) > PORTAL_USE_DIST) {
          return sendJson(res, 409, { ok: false, error: 'ポータルの近くへ行こう（よりみち島の広場）' });
        }
        const dest = typeof body.islandId === 'string' ? islandById(body.islandId) : null;
        if (!dest || !hasPortal(dest) || dest.id === here.id) {
          return sendJson(res, 400, { ok: false, error: 'その行き先はないよ' });
        }
        if (dest.unlock) {
          const result = await ensureIslandUnlocked(p, dest.id);
          if (!result.unlocked) {
            return sendJson(res, 409, islandLockedData(dest, result));
          }
        }
        if (!rateOk(p, 'portal', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const spot = portalArrivalPoint(dest);
        p.holding = null;
        p.x = spot.x; p.z = spot.z;
        p.rotY = Math.round(normalizeAngle(Math.PI / 2) * 1000) / 1000; // ポータル（東）を向く
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        maybeSavePlayerPosition(p, true);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, island: dest.id, islandName: dest.name,
          x: p.x, z: p.z, rotY: p.rotY,
        });
      }

      // はしご（崖の段差を登る／降りる。行き先はサーバー定義から引く）
      if (type === 'ladder') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中ははしごを使えない' });
        if (p.flying) return sendJson(res, 409, { ok: false, error: 'Fly中ははしごを使えない' });
        if (p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまははしごを使えない' });
        }
        const hit = islandAt(p.x, p.z);
        const isl = hit && hit.island;
        if (!isl || !ISLAND_VILLAGE_STYLE[isl.id]) {
          return sendJson(res, 409, { ok: false, error: 'はしごの近くへ行こう' });
        }
        if (isl.unlock) {
          const result = await ensureIslandUnlocked(p, isl.id);
          if (!result.unlocked) return sendJson(res, 409, islandLockedData(isl, result));
        }
        let best = null;
        for (const lad of islandLadders(isl.id)) {
          for (const [fromKey, toKey] of [['bottom', 'top'], ['top', 'bottom']]) {
            const from = { x: isl.ox + lad[fromKey].x, z: isl.oz + lad[fromKey].z };
            const dist = Math.hypot(p.x - from.x, p.z - from.z);
            if (dist <= 4.2 && (!best || dist < best.dist)) {
              best = { dist, up: fromKey === 'bottom',
                dest: { x: isl.ox + lad[toKey].x, z: isl.oz + lad[toKey].z } };
            }
          }
        }
        if (!best) return sendJson(res, 409, { ok: false, error: 'はしごの近くへ行こう' });
        if (!rateOk(p, 'ladder', 800)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const spot = findSafeSpotNear(best.dest.x, best.dest.z) || best.dest;
        p.x = spot.x; p.z = spot.z;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        maybeSavePlayerPosition(p, true);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, island: isl.id, up: best.up, x: p.x, z: p.z,
          y: Math.round(terrainHeightAt(p.x, p.z) * 100) / 100, rotY: p.rotY,
        });
      }

      if (type === 'boat_launch') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は船に乗れない' });
        if (p.flying) return sendJson(res, 409, { ok: false, error: 'Fly中は船を出せない（先にFlyをOFFにしてね）' });
        if (p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまは船を出せない' });
        }
        const boatId = usableBoatId(p.discordId, body.boatId);
        if (!boatId) return sendJson(res, 400, { ok: false, error: '船を持っていない' });
        const hit = islandAt(p.x, p.z);
        if (!hit) return sendJson(res, 409, { ok: false, error: '船着き場へ行こう' });
        const fromIsland = hit.island;
        if (fromIsland.portal) {
          return sendJson(res, 409, {
            ok: false,
            error: '🌀 ポータル島では船を出せないよ。帰りは広場のポータルからね',
          });
        }
        const dock = dockPoint(fromIsland);
        if (Math.hypot(p.x - dock.x, p.z - dock.z) > 4.5) {
          return sendJson(res, 409, { ok: false, error: '桟橋の船着き場へ行こう' });
        }
        if (!rateOk(p, 'boat_launch', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        // 出船位置（桟橋東端の沖）。他の船と重なる場合は少しずらす
        let spot = boatPoint(fromIsland);
        for (let i = 0; i < 12; i++) {
          const clash = [...players.values()].some((q) => q.boat
            && Math.hypot(q.boat.x - spot.x, q.boat.z - spot.z) < 3.2);
          if (!clash && isSea(spot.x, spot.z)) break;
          spot = { x: spot.x + 1.8, z: spot.z - 2.2 };
        }
        if (!isSea(spot.x, spot.z)) {
          return sendJson(res, 409, { ok: false, error: '船を出す場所がない' });
        }
        p.holding = null;
        p.boatId = boatId;
        p.boat = {
          boatId, x: spot.x, z: spot.z,
          rotY: Math.round(normalizeAngle(-Math.PI / 2) * 1000) / 1000, // 東向き
          passengers: [],
        };
        p.x = spot.x; p.z = spot.z; p.rotY = p.boat.rotY;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        broadcast('boat_launch', {
          id: p.id, boatId, island: fromIsland.id, x: spot.x, z: spot.z, rotY: p.boat.rotY,
        });
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, boatId, island: fromIsland.id,
          x: spot.x, z: spot.z, rotY: p.boat.rotY,
          speed: BOATS[boatId].speed,
        });
      }

      // 船の操縦移動（運転手のみ。速度上限・海上判定はサーバーで検証）
      if (type === 'boat_move') {
        if (!p.boat) return sendJson(res, 409, { ok: false, error: '船を操縦していない' });
        // 船上で巨大魚イベントの釣りをしている間は船を動かせない
        // （ウキと船が離れて釣りが壊れるため。運転手・同乗者どちらでも）
        const aboardFishing = p.state !== 'idle'
          || p.boat.passengers.some((pid) => {
            const q = players.get(pid);
            return q && q.state !== 'idle';
          });
        if (aboardFishing) {
          return sendJson(res, 200, {
            ok: true, dropped: true, fishing: true,
            x: p.boat.x, z: p.boat.z, rotY: p.boat.rotY, blocked: false,
          });
        }
        const x = Number(body.x);
        const z = Number(body.z);
        const rotY = Number(body.rotY);
        if (!Number.isFinite(x) || !Number.isFinite(z)) {
          return sendJson(res, 400, { ok: false, error: 'bad position' });
        }
        if (!rateOk(p, 'move', 40)) {
          return sendJson(res, 200, {
            ok: true, dropped: true,
            x: p.boat.x, z: p.boat.z, rotY: p.boat.rotY, blocked: false,
          });
        }
        const now = Date.now();
        // dt上限は2秒。クライアントは移動送信の応答を待ってから次を送るため、
        // 回線・Renderの遅延で送信間隔が伸びると、旧上限0.35秒では正常な
        // 移動でも距離が切り捨てられ、位置が定期的に巻き戻っていた
        // （ラバーバンディング）。速度上限自体は維持するので、経過時間に
        // 比例した分しか進めず、テレポート防止はそのまま効く。
        const dt = Math.max(0.05, Math.min(2.0, (now - p.lastMoveAt) / 1000));
        // 極端な座標では距離がInfinityになり移動量が0に潰れるため、
        // 海の境界へクランプしてから差分を取る
        let dx = Math.max(SEA_BOUNDS.minX, Math.min(SEA_BOUNDS.maxX, x)) - p.boat.x;
        let dz = Math.max(SEA_BOUNDS.minZ, Math.min(SEA_BOUNDS.maxZ, z)) - p.boat.z;
        const dist = Math.hypot(dx, dz);
        const boatSpeed = BOATS[p.boat.boatId].speed * BOAT_SPEED_MULT;
        const maxDist = boatSpeed * 1.4 * dt + 1.2;
        if (dist > maxDist) { dx *= maxDist / dist; dz *= maxDist / dist; }
        // 陸地・岩場には乗り上げられない（海岸沿いに滑る）
        const next = resolveBoatMove(
          { x: p.boat.x, z: p.boat.z },
          { x: p.boat.x + dx, z: p.boat.z + dz });
        p.boat.x = Math.round(next.x * 100) / 100;
        p.boat.z = Math.round(next.z * 100) / 100;
        if (Number.isFinite(rotY)) {
          // 旋回速度にも上限（1秒あたり約2.2rad＋猶予）
          const want = normalizeAngle(rotY);
          const diff = normalizeAngle(want - p.boat.rotY);
          const maxTurn = 2.2 * dt + 0.15;
          const applied = Math.max(-maxTurn, Math.min(maxTurn, diff));
          p.boat.rotY = Math.round(normalizeAngle(p.boat.rotY + applied) * 1000) / 1000;
        }
        p.x = p.boat.x; p.z = p.boat.z; p.rotY = p.boat.rotY;
        p.moving = body.moving === true;
        p.running = false;
        p.lastMoveAt = now;
        syncPassengers(p);
        broadcast('move', {
          id: p.id, x: p.x, z: p.z, rotY: p.rotY,
          moving: p.moving, running: false, rodId: p.rodId, level: p.level,
          boatId: p.boatId,
          boat: {
            boatId: p.boat.boatId, x: p.boat.x, z: p.boat.z,
            rotY: p.boat.rotY, passengers: p.boat.passengers.slice(),
          },
          riding: null,
        });
        for (const pid of p.boat.passengers) {
          const q = players.get(pid);
          if (!q) continue;
          broadcast('move', {
            id: q.id, x: q.x, z: q.z, rotY: q.rotY,
            moving: q.moving, running: false, rodId: q.rodId, level: q.level,
            boatId: q.boatId, boat: null, riding: p.id,
          });
        }
        return sendJson(res, 200, {
          ok: true, x: p.boat.x, z: p.boat.z, rotY: p.boat.rotY,
          blocked: next.blocked,
        });
      }

      // 他の人の船に同乗する（船着き場・海岸を問わず、船までの距離だけで判定）
      if (type === 'boat_board') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は船に乗れない' });
        if (p.flying) return sendJson(res, 409, { ok: false, error: 'Fly中は船に乗れない（先にFlyをOFFにしてね）' });
        if (p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまは船に乗れない' });
        }
        const driver = typeof body.driverId === 'string' ? players.get(body.driverId) : null;
        if (!driver || !driver.boat || driver.id === p.id) {
          return sendJson(res, 404, { ok: false, error: 'その船はないよ' });
        }
        if (driver.boat.passengers.length >= BOAT_MAX_PASSENGERS) {
          return sendJson(res, 409, { ok: false, error: 'その船は満員だよ' });
        }
        if (Math.hypot(p.x - driver.boat.x, p.z - driver.boat.z) > BOAT_BOARD_DIST) {
          return sendJson(res, 409, { ok: false, error: '船の近くへ行こう' });
        }
        if (!rateOk(p, 'boat_board', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        driver.boat.passengers.push(p.id);
        p.holding = null;
        p.riding = driver.id;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        syncPassengers(driver);
        broadcast('state', publicPlayer(driver));
        broadcast('state', publicPlayer(p));
        sendTo(driver, 'boat_passenger', { id: p.id, name: p.name, count: driver.boat.passengers.length });
        return sendJson(res, 200, {
          ok: true, driverId: driver.id, boatId: driver.boat.boatId,
          x: p.x, z: p.z, rotY: p.rotY,
        });
      }

      // 下船（島の海岸の近くならどこでも。運転手が降りたら同乗者も全員降りる）
      if (type === 'boat_leave') {
        if (!p.boat && !p.riding) {
          return sendJson(res, 409, { ok: false, error: '船に乗っていない' });
        }
        const driver = p.boat ? p : players.get(p.riding);
        const bx = driver && driver.boat ? driver.boat.x : p.x;
        const bz = driver && driver.boat ? driver.boat.z : p.z;
        const near = nearestCoastIsland(bx, bz);
        if (!near || near.dist > BOAT_DOCK_DIST) {
          return sendJson(res, 409, {
            ok: false,
            error: '島の近くまで来たら降りられるよ',
            nearestIsland: near ? near.island.id : null,
            nearestDist: near ? Math.round(near.dist) : null,
          });
        }
        if (!rateOk(p, 'boat_leave', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const island = near.island;
        // 未解放島へは上陸できない（ポータル島は船の航行範囲外なので
        // 通常はここに来ない。念のための判定）。
        // 運転手が解放済みで同乗者が未解放の場合は、同乗者だけ
        // 解放済み島の船着き場へ戻す。
        let lockedPassengerIds = null;
        if (island.unlock) {
          const result = await ensureIslandUnlocked(p, island.id);
          if (!result.unlocked) {
            return sendJson(res, 409, {
              ...islandLockedData(island, result),
              nearestIsland: island.id,
              nearestDist: Math.round(near.dist),
            });
          }
          if (p.boat && p.boat.passengers.length) {
            lockedPassengerIds = new Set();
            for (const pid of p.boat.passengers) {
              const q = players.get(pid);
              if (!q) continue;
              const qResult = await ensureIslandUnlocked(q, island.id);
              if (!qResult.unlocked) lockedPassengerIds.add(pid);
            }
          }
        }
        disembark(p, island, bx, bz, { lockedPassengerIds });
        return sendJson(res, 200, { ok: true, island: island.id, x: p.x, z: p.z });
      }

      if (type === 'profile') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は変更できない' });
        // 装備竿・レベル・船の同期（所有チェックはクライアント保存のため行わない）
        if (body.rodId !== undefined) p.rodId = validRodId(body.rodId);
        if (body.level !== undefined) p.level = validLevel(body.level);
        if (body.boatId !== undefined) p.boatId = usableBoatId(p.discordId, body.boatId);
        if (body.enchantLevel !== undefined) p.enchantLevel = validEnchantLevel(body.enchantLevel);
        if (body.bagCount !== undefined) {
          const n = Math.floor(Number(body.bagCount));
          if (Number.isFinite(n)) p.bagCount = Math.max(0, Math.min(BAG_MAX, n));
        }
        broadcast('state', publicPlayer(p));
        refreshPlayerUnlocks(p).catch(() => {});
        return sendJson(res, 200, {
          ok: true, rodId: p.rodId, level: p.level, boatId: p.boatId,
          enchantLevel: p.enchantLevel || 0,
        });
      }

      if (type === 'cast') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は釣りができない' });
        if (p.flying) return sendJson(res, 409, { ok: false, error: 'Fly中は釣りができない（先にFlyをOFFにしてね）' });
        if (p.state !== 'idle') return sendJson(res, 409, { ok: false, error: '釣りの最中だよ' });
        // 船上は通常釣り不可。巨大魚イベントの半径内だけ例外で、
        // 運転手も同乗者もキャストできる（船は釣り中動かせない）。
        const giantHere = !!(giantEvent && (p.boat || p.riding)
          && Math.hypot(p.x - giantEvent.x, p.z - giantEvent.z) <= GIANT_RADIUS);
        if ((p.boat || p.riding) && !giantHere) {
          return sendJson(res, 409, { ok: false, error: '船の上では釣りができない' });
        }
        // 水がある場所ならどこでも釣れる（海・ため池）。島は現在位置から
        // サーバーが判定し、ウキが落ちる水面（海/池）で魚プールが決まる。
        // 巨大魚イベント中は最寄り島の小魚プールを使う（レベル差なし）。
        const castHit = giantHere
          ? { island: nearestDockIsland(p.x, p.z).island, pier: false }
          : islandAt(p.x, p.z);
        if (!castHit) {
          return sendJson(res, 409, { ok: false, error: '水辺へ行こう' });
        }
        const castIsland = castHit.island;
        if (castIsland.id === DEEP_ISLAND.id) {
          return sendJson(res, 409, { ok: false, error: 'ここでは釣れないよ' });
        }
        if (castIsland.unlock && !giantHere) {
          const result = await ensureIslandUnlocked(p, castIsland.id);
          if (!result.unlocked) {
            return sendJson(res, 409, islandLockedData(castIsland, result));
          }
        }
        p.castIslandId = giantHere ? null : castIsland.id;
        p.castGiantEventId = giantHere ? giantEvent.id : null;
        p.castGiantFish = false;
        // 島ごとの必要レベル：足りなくてもキャストはできるが、リールゲージの
        // 増え方はレベル差で変わる（差1=+20/秒〜差5以上=+5/秒、外れると
        // -26〜-34/秒）。差が大きいほど満タンは難しい（不可能ではない）。判定は
        // サーバーが把握するレベル（入室時にセーブから種付けし、profile同期・
        // セーブ保存で更新）で行い、キャスト申告では上げない。
        // reel_result 側では、満タン到達に必要な最短時間より早い成功申告を
        // 拒否する（改変クライアント対策）。
        const levelDiff = giantHere ? 0 : Math.max(0,
          (castIsland.requiredLevel || 1) - (p.level || 1));
        const underLevel = levelDiff > 0;
        // オート釣りは運営付与された人だけ。付与なしのオート申告は拒否する
        // （通常釣りとして扱うと抽選制限を回避できてしまうため）。
        const autoCast = body.auto === true;
        if (LUMI_MODE && autoCast) {
          return sendJson(res, 403, {
            ok: false, error: 'ルミ版ではオート釣りはないよ',
          });
        }
        if (autoCast && !p.autoGranted) {
          return sendJson(res, 403, {
            ok: false, error: 'オート釣りは運営の付与が必要だよ',
          });
        }
        p.castAuto = autoCast;
        // 竿・餌・パワー・向きはカタログ等で検証（不正IDは初期竿／餌なし）
        const rodId = validRodId(body.rodId);
        const baitId = validBaitId(body.baitId);
        const rod = RODS[rodId];
        const bait = baitId ? BAITS[baitId]
          : { luck: 0, lure: 0, resilience: 0, mutationMult: 1, mutationMaxLevel: 0 };
        let power = Number(body.power);
        if (!Number.isFinite(power)) power = 50;
        power = Math.max(0, Math.min(100, power));
        const castRotY = Number.isFinite(Number(body.rotY)) ? Number(body.rotY) : p.rotY;
        const castTarget = findCastTarget(p.x, p.z, castRotY, power);
        if (!castTarget) {
          return sendJson(res, 409, {
            ok: false, error: '水の近くで、水に向かって投げよう', island: castIsland.id,
          });
        }
        // 着水地点が別の未解放島の池等の場合も拒否する（現在島判定の補完）
        if (castTarget.islandId && castTarget.islandId !== castIsland.id) {
          const targetIsland = islandById(castTarget.islandId);
          if (targetIsland && targetIsland.unlock) {
            const result = await ensureIslandUnlocked(p, targetIsland.id);
            if (!result.unlocked) {
              return sendJson(res, 409, islandLockedData(targetIsland, result));
            }
          }
        }
        if (!rateOk(p, 'cast', 800)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        p.holding = null; // 釣り始めると手に持つのをやめる
        p.rodId = rodId;
        p.castRod = rod;
        p.castUnderLevel = underLevel;
        p.castLevelDiff = levelDiff;
         const enchRef = LUMI_MODE ? null : sanitizeEnchantRef(body.enchant);
const ench = enchRef? enchRef.effects: { };
p.castEnchant = ench;
p.enchantLevel = enchRef? enchRef.glow: 0;
p.hookWindowMs = ench.hookWindowMs || 0;
p.castControl = rod.control + (ench.control || 0);
p.castRodId = rodId;
// 竿の熟練度（サーバー統計。初回キャストだけ読み、以後は釣果記録で更新。
// オート釣りではボーナスも熟練カウントも付かない）
let mastery = rodMastery(0);
if (!autoCast && p.discordId) {
  if (!p.masteryCounts) {
    try {
      const sStore = statsStore(authConfig());
      const raw = sStore ? await sStore.get(p.discordId).catch(() => null) : null;
      p.masteryCounts = raw ? sanitizeCatchStats(raw).rodCatches : {};
    } catch (_) { p.masteryCounts = {}; }
  }
  mastery = rodMastery(p.masteryCounts[rodId] || 0);
}
p.castMastery = mastery;
p.castResilience = rod.resilience + bait.resilience + (ench.resilience || 0)
  + mastery.resilience;
const weather = castIsland.id === ABYSS_ISLAND.id
  ? WEATHERS.sunny : weatherAt(); // 深海・水中では天候効果なし
// 潮は海だけ、魚影はウキが半径内に入ったときだけ（どちらもオート無効）
const tide = (!autoCast && castTarget.kind === 'sea'
  && castIsland.id !== ABYSS_ISLAND.id) ? tideAt() : null;
const shadow = (!autoCast && !giantHere && castIsland.id !== ABYSS_ISLAND.id)
  ? shadowHit(castIsland, castTarget.x, castTarget.z, castTarget.kind) : null;
p.castShadow = !!shadow;
const luck = rod.luck + bait.luck + (ench.luck || 0)
+ (power >= 75? 10: 0) + weather.luck
+ mastery.luck + (tide ? tide.luck : 0) + (shadow ? SHADOW_LUCK : 0);
const lure = Math.max(0, rod.lure + bait.lure + (ench.lure || 0) + weather.lure
  + mastery.lure + (tide ? tide.lure : 0) + (shadow ? SHADOW_LURE : 0));
        // ウキの方向を向く（池でも海でも）
        p.rotY = Math.round(normalizeAngle(
          Math.atan2(-(castTarget.x - p.x), -(castTarget.z - p.z))) * 1000) / 1000;
        p.moving = false;
        p.running = false;
        // 管理者パネルで「次に釣れる魚」が固定されていたらそれを釣る
        // （島・水面を問わず1回だけ。定義が消えていたら通常抽選に戻る）
        // 次回釣果固定は手動キャストのみ（オートで高レアを稼げないように。
        // オート時は固定を消費せず残す）
        const fixed = (!autoCast && p.adminNextFish)
          ? adminFishFromSpec(p.adminNextFish) : null;
        if (!autoCast) p.adminNextFish = null;
        // 餌の変異効果は格上の島では無効（安い餌の持ち込み対策。
        // エンチャントの変異倍率とは掛け算で、drawFish側で上限12）
        const baitMutationMult = (castIsland.requiredLevel || 1)
          <= (bait.mutationMaxLevel || 0) ? (bait.mutationMult || 1) : 1;
        // 巨大魚イベント: 手動キャストだけ低い確率で巨大魚がかかる。
        // オートでは巨大魚は釣れず小魚のみ。残り時間切れ後の
        // キャスト（決着待ちの延長中）も小魚のみ。
        const giantRoll = giantHere && !autoCast && !(fixed && fixed.fish)
          && Date.now() < giantEvent.endsAt
          && Math.random() < GIANT_CHANCE;
        p.castGiantFish = !!giantRoll;
        p.fish = (fixed && fixed.fish)
          ? fixed.fish
          : giantRoll
            ? makeGiantFish()
            : drawFish(luck, castIsland.id, castTarget.kind, {
mutationMult: (ench.mutationMult || 1) * baitMutationMult,
sizeBias: ench.sizeBias, auto: autoCast,
maxTier: giantHere ? 2 : undefined, // イベント範囲は小魚（レア以下）
}); // 秘匿抽選
        p.state = 'waiting';
        p.shakeCount = 0;
        p.bobber = {
          x: castTarget.x, y: castTarget.y, z: castTarget.z, kind: castTarget.kind,
        };
        // オート釣りはShakeを自分で押せないので、基準待ちは旧仕様のまま
        // （半分）にして放置のペースを変えない
        const baseDelay = (BITE_MIN_MS + Math.random() * Math.max(0, BITE_MAX_MS - BITE_MIN_MS))
          * (autoCast ? 0.5 : 1);
        const delay = Math.round(baseDelay * 100 / (100 + lure)); // Lureで短縮
        p.biteAt = Date.now() + delay;
        clearTimers(p);
        scheduleBite(p);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, bobber: p.bobber, rodId, baitId, power,
          biteInMs: delay, island: castIsland.id, water: castTarget.kind,
          underLevel, levelDiff, underLevelGain: underLevelGain(levelDiff),
          auto: autoCast, requiredLevel: castIsland.requiredLevel || 1,
          level: p.level || 1, weather: weather.id,
          tide: tide ? tide.id : null, shadow: !!shadow,
          mastery: { level: mastery.level, count: mastery.count },
          giant: giantHere,
        });
      }

      if (type === 'shake') {
        if (p.state !== 'waiting') return sendJson(res, 409, { ok: false, error: 'not waiting' });
        if (!rateOk(p, 'shake', 200)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        if (p.shakeCount >= 14) {
          return sendJson(res, 200, { ok: true, reducedMs: 0, remainingMs: Math.max(0, p.biteAt - Date.now()) });
        }
        p.shakeCount += 1;
        const now = Date.now();
         const want = (SHAKE_REDUCE_MIN_MS + Math.random() * SHAKE_REDUCE_RANGE_MS)
* ((p.castEnchant && p.castEnchant.shakeMult) || 1); // 前倒し（エンチャントで増幅）
        // 即時アタリにはならないよう、最低400msは残す。
        // ただし残り400ms未満で押してもアタリを後ろへずらさない
        const newBiteAt = Math.min(p.biteAt, Math.max(now + 400, p.biteAt - want));
        const reducedMs = Math.max(0, p.biteAt - newBiteAt);
        p.biteAt = newBiteAt;
        scheduleBite(p);
        broadcast('shake', { id: p.id });
        return sendJson(res, 200, {
          ok: true, reducedMs: Math.round(reducedMs),
          remainingMs: Math.max(0, p.biteAt - now),
        });
      }

      if (type === 'hook') {
        if (p.state === 'waiting') {
          escape(p, 'early');
          return sendJson(res, 200, { ok: true, hooked: false, reason: 'early' });
        }
        if (p.state !== 'bite') return sendJson(res, 409, { ok: false, error: 'no bite' });
         if (Date.now() > p.biteAt + HOOK_WINDOW_MS + (p.hookWindowMs || 0) + HOOK_GRACE_MS) {
          escape(p, 'late');
          return sendJson(res, 200, { ok: true, hooked: false, reason: 'late' });
        }
        clearTimers(p);
        p.state = 'reeling';
        p.hookAt = Date.now();
        p.reelTimer = setTimeout(() => {
          if (p.state === 'reeling' && players.has(p.id)) escape(p, 'timeout');
        }, MAX_REEL_MS);
        broadcast('state', publicPlayer(p));
         const rod = p.castRod || RODS.wood;
const ench = p.castEnchant || { };
return sendJson(res, 200, {
ok: true, hooked: true,
power: fishPower(p.fish), minReelMs: effectiveMinReelMs(p),
tier: RARITY_TIER[p.fish.rarity]?? 0,
heavy: p.fish.weightKg > rod.maxKg * (1 + (ench.maxKgPct || 0)),
control: p.castControl?? rod.control,
resilience: p.castResilience || rod.resilience,
underLevel:!!p.castUnderLevel,
levelDiff: p.castLevelDiff || 0,
underLevelGain: underLevelGain(p.castLevelDiff || 0),
startProgress: ench.startProgress || 0,
gainMult: (ench.gainMult || 1) * (p.castGiantFish ? GIANT_GAIN_MULT : 1),
decayMult: (ench.decayMult || 1) * (p.castGiantFish ? 1.3 : 1),
fishSpeedMult: (ench.fishSpeedMult || 1) * (p.castGiantFish ? 1.25 : 1),
giant: !!p.castGiantFish,
fatigueSec: ench.fatigueSec || 0,
heavyIgnore:!!ench.heavyIgnore,
});
      }

      if (type === 'reel_result') {
        if (p.state !== 'reeling' || !p.fish) {
          return sendJson(res, 409, { ok: false, error: 'not reeling' });
        }
        const elapsed = Date.now() - p.hookAt;
        if (body.success) {
          // レベル不足時はゲージが underLevelGain(差)/秒（gainMult倍）しか進まないため、
          // 開始進捗（35＋startProgress、上限95）から満タンまでの最短時間
          // より早い成功申告はあり得ないとして拒否する。十分な時間を
          // かけて満タンにすれば釣れる（極めて難しいが不可能ではない）。
          const minMs = effectiveMinReelMs(p);
          if (elapsed < minMs * 0.85) {
            return sendJson(res, 400, { ok: false, error: 'too fast' });
          }
          if (elapsed > MAX_REEL_MS) {
            escape(p, 'timeout');
            return sendJson(res, 200, { ok: true, caught: false, reason: 'timeout' });
          }
          // await（バッグ記録・クエスト進捗）の前に状態を確定させる。
          // 並行送信された2件目の reel_result は reeling でないため
          // 409になり、同じ魚が2回バッグに入らない
          const fish = p.fish;
          p.fish = null;
          p.state = 'resolving';
          clearTimers(p);
const ench = p.castEnchant || { };
// 巨大魚はトロフィー価格・XP固定（エンチャント倍率で膨らませない）
if (!fish.giant && ench.priceMult) fish.price = Math.max(1, Math.round(fish.price * ench.priceMult));
if (!fish.giant && ench.xpMult) fish.xp = Math.round(fish.xp * ench.xpMult);
// コンボ（サーバー判定の連続匹数。オートでは付かず、連続もリセット）
if (p.castAuto) {
  p.catchStreak = 0;
  fish.combo = 0;
  fish.comboXpBonus = 0;
} else {
  p.catchStreak = (p.catchStreak || 0) + 1;
  fish.combo = p.catchStreak;
  fish.comboXpBonus = Math.round(fish.xp * comboXpRate(p.catchStreak));
  fish.xp += fish.comboXpBonus;
}
fish.shadow = !!p.castShadow;
// コイン統一: ログイン中は釣果をサーバーバッグへ記録する
          // （売却はこの記録がある魚だけ）。満杯なら逃がす。
          // bagged=null はゲスト／財布未使用（クライアントのローカルバッグ）。
          fish.bagged = null;
          fish.bagCount = null;
          if (p.discordId) {
            const cfg = authConfig();
            const store = walletStore(cfg);
            if (store) {
              try {
                const rec = await withWalletLock(p.discordId, async () => {
                  const added = await store.addBag(p.discordId, fish);
                  // 解放判定用の釣果統計（バッグ満杯でも釣り上げ自体は記録）
                  const st = await recordCatchStatsLocked(cfg, p.discordId, fish,
                    p.castIslandId || null, {
                      rodId: p.castRodId || p.rodId, name: p.name,
                      auto: !!p.castAuto,
                    }).catch(() => null);
                  if (st) {
                    p.masteryCounts = st.rodCatches || {};
                    const m = rodMastery(
                      p.masteryCounts[p.castRodId || p.rodId] || 0);
                    fish.mastery = {
                      rodId: p.castRodId || p.rodId,
                      level: m.level, count: m.count,
                      leveledUp: !p.castAuto && p.castMastery
                        && m.level > p.castMastery.level,
                    };
                  }
                  return added;
                });
                fish.bagged = !!rec;
                fish.bagId = rec ? rec.id : null;
                fish.bagCount = (await store.listBag(p.discordId)).length;
              } catch (_) {
                fish.bagged = false; // DB障害時は記録できず逃がす扱い
              }
              await refreshPlayerUnlocks(p).catch(() => {});
            }
          }
          // エンチャント石（0.8%×stoneMult。海・池・全島共通、魚とは別枠）
           fish.enchantStone = Math.random()
< Math.min(1, STONE_RATE * (ench.stoneMult || 1));
          if (p.discordId && fish.bagged) {
            await questProgress(p.discordId, { fish }).catch(() => {});
          }
          const entry = {
            id: p.id, name: p.name, color: p.color, fish,
            at: Date.now(),
          };
          feed.push(entry);
          if (feed.length > 20) feed.shift();
          // 巨大魚を釣り上げたらイベント終了（1人だけ）。バッグ満杯で
          // 逃がした場合はイベント継続で、他の人も挑戦できる。
          const giantCaught = !!(fish.giant && fish.bagged !== false
            && giantEvent && p.castGiantEventId === giantEvent.id);
          if (p.state === 'resolving') setIdle(p);
          broadcast('catch', entry);
          broadcast('state', publicPlayer(p));
          if (giantCaught) endGiantEvent('caught', p.name);
          return sendJson(res, 200, { ok: true, caught: true, fish });
        }
        escape(p, body.reason === 'break' ? 'break' : 'escaped');
        return sendJson(res, 200, { ok: true, caught: false });
      }

      // 深海へ潜る（公開エリア。深海の渦の近くで船から。同乗者も一緒に潜る）
      if (type === 'dive_abyss') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は潜れない' });
        if (p.state !== 'idle' || (!p.boat && !p.riding)) {
          return sendJson(res, 409, { ok: false, error: 'いまは潜れない' });
        }
        const driver = p.boat ? p : players.get(p.riding);
        if (!driver || !driver.boat) {
          return sendJson(res, 409, { ok: false, error: 'いまは潜れない' });
        }
        if (Math.hypot(driver.boat.x - ABYSS_VORTEX.x, driver.boat.z - ABYSS_VORTEX.z) > ABYSS_VORTEX.r) {
          return sendJson(res, 409, { ok: false, error: '深海の渦の近くへ行こう' });
        }
        if (!rateOk(p, 'dive', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const occupants = [driver, ...driver.boat.passengers
          .map((id) => players.get(id)).filter(Boolean)];
        driver.boat = null;
        occupants.forEach((q, i) => {
          q.holding = null;
          q.boat = null;
          q.riding = null;
          q.x = ABYSS_SPAWN.x + (i - (occupants.length - 1) / 2) * 1.6;
          q.z = ABYSS_SPAWN.z;
          q.rotY = 0;
          q.moving = false; q.running = false;
          q.lastMoveAt = Date.now();
          maybeSavePlayerPosition(q, true);
          broadcast('state', publicPlayer(q));
          if (q.id !== p.id) sendTo(q, 'dived', { x: q.x, z: q.z, abyss: true });
        });
        return sendJson(res, 200, { ok: true, x: p.x, z: p.z, rotY: p.rotY, abyss: true });
      }

      // 渦に潜る（隠し要素。船で渦の近くにいるときだけ。同乗者も一緒に潜る）
      if (type === 'dive') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は潜れない' });
        if (p.state !== 'idle' || (!p.boat && !p.riding)) {
          return sendJson(res, 409, { ok: false, error: 'いまは潜れない' });
        }
        const driver = p.boat ? p : players.get(p.riding);
        if (!driver || !driver.boat) {
          return sendJson(res, 409, { ok: false, error: 'いまは潜れない' });
        }
        if (Math.hypot(driver.boat.x - WHIRLPOOL.x, driver.boat.z - WHIRLPOOL.z) > WHIRLPOOL.r) {
          return sendJson(res, 409, { ok: false, error: 'いまは潜れない' });
        }
        if (!rateOk(p, 'dive', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const occupants = [driver, ...driver.boat.passengers
          .map((id) => players.get(id)).filter(Boolean)];
        driver.boat = null;
        occupants.forEach((q, i) => {
          q.holding = null;
          q.boat = null;
          q.riding = null;
          q.x = DEEP_SPAWN.x + (i - (occupants.length - 1) / 2) * 1.6;
          q.z = DEEP_SPAWN.z;
          q.rotY = 0;
          q.moving = false; q.running = false;
          q.lastMoveAt = Date.now();
          maybeSavePlayerPosition(q, true);
          broadcast('state', publicPlayer(q));
          if (q.id !== p.id) sendTo(q, 'dived', { x: q.x, z: q.z });
        });
        return sendJson(res, 200, { ok: true, x: p.x, z: p.z, rotY: p.rotY });
      }

      // 水中から浮上する（船を持っていれば渦の上に船を出し、無ければ桟橋へ）
      if (type === 'surface') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は使えない' });
        const fromAbyss = inAbyssZone(p.x, p.z);
        if (p.state !== 'idle' || p.boat || p.riding
            || (!inDeepZone(p.x, p.z) && !fromAbyss)) {
          return sendJson(res, 409, { ok: false, error: 'いまは浮上できない' });
        }
        if (!rateOk(p, 'surface', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const boatId = usableBoatId(p.discordId, body.boatId);
        if (boatId) {
          let spot = fromAbyss
            ? { x: ABYSS_VORTEX.x, z: ABYSS_VORTEX.z }
            : { x: WHIRLPOOL.x, z: WHIRLPOOL.z };
          for (let i = 0; i < 12; i++) {
            const clash = [...players.values()].some((q) => q.boat
              && Math.hypot(q.boat.x - spot.x, q.boat.z - spot.z) < 3.2);
            if (!clash && isSea(spot.x, spot.z)) break;
            spot = { x: spot.x + 2.4, z: spot.z - 2.4 };
          }
          p.boatId = boatId;
          p.boat = {
            boatId, x: spot.x, z: spot.z,
            rotY: Math.round(normalizeAngle(-Math.PI / 2) * 1000) / 1000,
            passengers: [],
          };
          p.x = spot.x; p.z = spot.z; p.rotY = p.boat.rotY;
          p.moving = false; p.running = false;
          p.lastMoveAt = Date.now();
          maybeSavePlayerPosition(p, true);
          broadcast('state', publicPlayer(p));
          return sendJson(res, 200, {
            ok: true, boatId, x: spot.x, z: spot.z, rotY: p.boat.rotY,
            speed: BOATS[boatId].speed,
          });
        }
        const home = islandById('home');
        const spot = disembarkPoint(home);
        p.x = spot.x; p.z = spot.z; p.rotY = 0;
        p.moving = false; p.running = false;
        p.lastMoveAt = Date.now();
        maybeSavePlayerPosition(p, true);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, island: 'home', x: p.x, z: p.z, rotY: 0 });
      }

      // 竿のエンチャント（水中ゾーンの祭壇の近くで、石1個消費はクライアント側。
      // 石・竿・現在の段階はセーブ保存のため、ここでは場所と上限だけ検証する）
      if (type === 'enchant') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は使えない' });
        if (p.state !== 'idle' || p.boat || p.riding
            || !inDeepZone(p.x, p.z)
            || Math.hypot(p.x - DEEP_ALTAR.x, p.z - DEEP_ALTAR.z) > 5.5) {
          return sendJson(res, 409, { ok: false, error: 'ここではできない' });
        }
         const rodId = validRodId(body.rodId);
if (!rateOk(p, 'enchant', 800)) return sendJson(res, 429, { ok: false, error: 'too fast'});
// 毎回リセット方式：45種からランダムに1種（段階I〜III）が付く。
// 前のエンチャントは消える。竿ごとに個別保持（保存はクライアント）。
const { def, tier} = rollEnchant();
const glow = Math.min(10, (ENCHANT_RARITY_RANK[def.rarity] || 1) + tier - 1);
if (rodId === p.rodId) p.enchantLevel = glow;
broadcast('state', publicPlayer(p));
return sendJson(res, 200, {
ok: true, rodId,
enchant: { id: def.id, tier},
def: { id: def.id, name: def.name, rarity: def.rarity},
effects: enchantEffects(def, tier),
glow,
});
      }

      // 魚を手に持つ（バッグの魚を選ぶ。魚自体はバッグに残り、あげた時点で移管）
      if (type === 'hold_fish') {
        if (p.spectator || p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまは手に持てない' });
        }
        if (!rateOk(p, 'hold', 300)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const store = p.discordId ? walletStore(authConfig()) : null;
        if (store && !(typeof body.fishId === 'string' && body.fishId)) {
          // ログイン中はサーバーバッグの記録がある魚だけ持てる
          // （魚オブジェクト申告を許すと、あげたときに魚が複製できてしまう）
          return sendJson(res, 409, { ok: false, error: 'その魚はバッグにいないよ' });
        }
        if (store) {
          const bag = await store.listBag(p.discordId);
          const rec = bag.find((r) => r.id === body.fishId);
          if (!rec) {
            return sendJson(res, 409, { ok: false, error: 'その魚はバッグにいないよ' });
          }
          if (rec.fish && rec.fish.locked) {
            return sendJson(res, 409, { ok: false, error: '保存中の魚は手に持てないよ（🔒を外してね）' });
          }
          p.holding = { bagId: rec.id, fish: rec.fish };
        } else {
          // ゲスト（ローカルバッグ）: 魚名をカタログで検証して表示用に保持
          const raw = (body.fish && typeof body.fish === 'object') ? body.fish : {};
          const def = allFishDefs().find((f) => f.name === raw.name);
          if (!def) return sendJson(res, 400, { ok: false, error: 'その魚は持てないよ' });
          // 変異は既知の名前だけ・同種重複なし・最大2つに正規化する
          const entries = fishMutationEntries(raw);
          const size = Math.max(def.minCm,
            Math.min(def.maxCm, Math.floor(Number(raw.size)) || def.minCm));
          const fish = makeFish(def, entries, size);
          // ゲストの売却額はローカル計算のため、申告価格を上限内で引き継ぐ
          const claimed = Math.floor(Number(raw.price));
          if (Number.isFinite(claimed) && claimed > 0) {
            fish.price = Math.min(claimed, 200000);
          }
          p.holding = { bagId: null, fish };
        }
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, holding: publicPlayer(p).holding });
      }

      if (type === 'unhold_fish') {
        p.holding = null;
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, holding: null });
      }

      // エンチャント石を手に持つ（所持数はサーバーがセーブで検証する。
      // ゲストはローカルセーブのみなので表示だけ保持する）
      if (type === 'hold_stone') {
        if (p.spectator || p.state !== 'idle' || p.boat || p.riding) {
          return sendJson(res, 409, { ok: false, error: 'いまは手に持てない' });
        }
        if (!rateOk(p, 'hold', 300)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        if (p.discordId) {
          const rec = await readAccountSave(p.discordId).catch(() => null);
          if (!rec || stonesOfSave(rec.save) < 1) {
            return sendJson(res, 409, { ok: false, error: 'エンチャント石を持っていないよ' });
          }
        }
        p.holding = { kind: 'stone' };
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, holding: publicPlayer(p).holding });
      }

      // 手に持ったエンチャント石を近くのプレイヤーへあげる（1個移管）。
      // 両者ログイン中はサーバーが両セーブの所持数を増減させる（複製防止）。
      if (type === 'give_stone') {
        if (p.spectator || p.state !== 'idle' || p.boat || p.riding
            || !p.holding || p.holding.kind !== 'stone') {
          return sendJson(res, 409, { ok: false, error: 'いまはあげられない' });
        }
        const target = players.get(body.toId);
        if (!target || target.id === p.id || target.spectator
            || target.state !== 'idle' || target.boat || target.riding) {
          return sendJson(res, 409, { ok: false, error: 'その人にはいまあげられない' });
        }
        if (Math.hypot(p.x - target.x, p.z - target.z) > 4.5) {
          return sendJson(res, 409, { ok: false, error: 'もっと近づいてあげよう' });
        }
        if (!rateOk(p, 'give', 800)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        if (!!p.discordId !== !!target.discordId) {
          return sendJson(res, 409, { ok: false, error: 'その人にはあげられないよ' });
        }
        let giverStones = null;
        let targetStones = null;
        if (p.discordId && target.discordId) {
          const transfer = async () => {
            const giverRec = await readAccountSave(p.discordId);
            if (!giverRec || stonesOfSave(giverRec.save) < 1) {
              return { status: 409, error: 'エンチャント石を持っていないよ' };
            }
            const targetRec = await readAccountSave(target.discordId);
            const giverSave = { ...giverRec.save, stones: stonesOfSave(giverRec.save) - 1 };
            const targetSave = {
              ...(targetRec ? targetRec.save : {}),
              stones: stonesOfSave(targetRec && targetRec.save) + 1,
            };
            await writeAccountSave(p.discordId, p.name, giverSave);
            await writeAccountSave(target.discordId, target.name, targetSave);
            giverStones = giverSave.stones;
            targetStones = targetSave.stones;
            return { status: 200 };
          };
          let result;
          if (p.discordId !== target.discordId) {
            const [first, second] = [p.discordId, target.discordId].sort();
            result = await withWalletLock(first,
              () => withWalletLock(second, transfer));
          } else {
            result = await withWalletLock(p.discordId, transfer);
          }
          if (result.status !== 200) {
            return sendJson(res, result.status, { ok: false, error: result.error });
          }
        }
        p.holding = null;
        sendTo(target, 'stone_gift', {
          fromId: p.id, fromName: p.name, stones: targetStones,
        });
        broadcast('state', publicPlayer(p));
        broadcast('state', publicPlayer(target));
        return sendJson(res, 200, {
          ok: true, toId: target.id, toName: target.name, stones: giverStones,
        });
      }

      // 手に持った魚を近くのプレイヤーへあげる（サーバーバッグ間は記録を移管）
      if (type === 'give_fish') {
        if (p.spectator || p.state !== 'idle' || p.boat || p.riding || !p.holding
            || p.holding.kind === 'stone') {
          return sendJson(res, 409, { ok: false, error: 'いまはあげられない' });
        }
        const target = players.get(body.toId);
        if (!target || target.id === p.id || target.spectator
            || target.state !== 'idle' || target.boat || target.riding) {
          return sendJson(res, 409, { ok: false, error: 'その人にはいまあげられない' });
        }
        if (Math.hypot(p.x - target.x, p.z - target.z) > 4.5) {
          return sendJson(res, 409, { ok: false, error: 'もっと近づいてあげよう' });
        }
        if (!rateOk(p, 'give', 800)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const fish = { ...p.holding.fish };
        delete fish.bagged; delete fish.bagCount; delete fish.bagId;
        delete fish.enchantStone;
        const store = walletStore(authConfig());
        const giverStore = (store && p.discordId && p.holding.bagId) ? store : null;
        const targetStore = (store && target.discordId) ? store : null;
        if (targetStore && p.discordId && !p.holding.bagId) {
          // 裏付けのない手持ちをサーバーバッグへ入れると複製になる
          return sendJson(res, 409, { ok: false, error: 'その魚はあげられないよ' });
        }
        const doTransfer = async () => {
          if (giverStore) {
            const bag = await giverStore.listBag(p.discordId);
            const rec = bag.find((r) => r.id === p.holding.bagId);
            if (!rec) {
              return { status: 409, error: 'その魚はもうバッグにいないよ' };
            }
            if (rec.fish && rec.fish.locked) {
              return { status: 409, error: '保存中の魚はあげられないよ（🔒を外してね）' };
            }
          }
          if (targetStore) {
            const rec = await targetStore.addBag(target.discordId, fish);
            if (!rec) return { status: 409, error: `${target.name}のバッグが満杯だよ` };
          } else if ((target.bagCount || 0) >= BAG_MAX) {
            return { status: 409, error: `${target.name}のバッグが満杯だよ` };
          }
          if (giverStore) await giverStore.markSold(p.discordId, [p.holding.bagId]);
          return { status: 200 };
        };
        let result;
        if (giverStore && targetStore && p.discordId !== target.discordId) {
          const [first, second] = [p.discordId, target.discordId].sort();
          result = await withWalletLock(first,
            () => withWalletLock(second, doTransfer));
        } else if (giverStore || targetStore) {
          result = await withWalletLock(
            giverStore ? p.discordId : target.discordId, doTransfer);
        } else {
          result = await doTransfer();
        }
        if (result.status !== 200) {
          return sendJson(res, result.status, { ok: false, error: result.error });
        }
        p.holding = null;
        if (Number.isFinite(target.bagCount)) {
          target.bagCount = Math.min(BAG_MAX, target.bagCount + 1);
        }
        sendTo(target, 'fish_gift', {
          fromId: p.id, fromName: p.name, fish,
        });
        broadcast('state', publicPlayer(p));
        broadcast('state', publicPlayer(target));
        return sendJson(res, 200, {
          ok: true, fish, toId: target.id, toName: target.name,
        });
      }

      if (type === 'chat') {
        if (!rateOk(p, 'chat', 1200)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const text = sanitizeText(body.text, 80);
        if (!text) return sendJson(res, 400, { ok: false, error: 'empty' });
        const msg = { id: p.id, name: p.name, color: p.color, text, at: Date.now() };
        chatLog.push(msg);
        if (chatLog.length > 30) chatLog.shift();
        broadcast('chat', msg);
        return sendJson(res, 200, { ok: true });
      }

      if (type === 'stamp') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中はスタンプを出せない' });
        if (!rateOk(p, 'stamp', 900)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        if (!STAMPS.includes(body.stamp)) return sendJson(res, 400, { ok: false, error: 'bad stamp' });
        broadcast('stamp', { id: p.id, stamp: body.stamp });
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 400, { ok: false, error: 'unknown type' });
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 400, { ok: false, error: 'bad request' });
    else { try { res.end(); } catch (_) {} }
  }
});

if (require.main === module) {
  ensureWorldLoaded().finally(() => {
    server.listen(PORT, () => {
      console.log(`yorimichi-fishing listening on :${PORT}`);
    });
  });
}
module.exports = {
  LUMI_MODE, FISHING_MODE, CURRENCY_NAME, TABLE_PREFIX, tableName,
  BAIT_PACK_SIZE, LUMI_ROD_IDS, LUMI_BAIT_IDS, LUMI_FISH_VALUES,
  lumiFishPrice, lumiFishPriceEV, inspectLoginLinkToken, lumiAccessDenied,
  catalogDef,
  server, drawFish, VARIANTS, RODS, BAITS, BOATS,
  BUILTIN_ISLANDS, RARITIES, FISH_MODELS,
  get ISLANDS() { return ISLANDS; },
  get WALK_RECTS() { return WALK_RECTS; },
  get LAND_RECTS() { return LAND_RECTS; },
  get FISH() { return allFishDefs(); },
  worldDef, validateIslandDef, validateFishDef, ensureWorldLoaded,
  inWalkArea, clampToWalkArea, islandAt, islandAtPier, islandById,
  resolveWalkMove, insideObstacle, isSea, resolveBoatMove, nearestDockIsland, nearestCoastIsland, landingPoint,
  terrainHeightLocal, terrainHeightAt, terrainGradientAt, plazaPoint,
  ISLAND_TERRAIN_FEATURES, ISLAND_FEATURE_PROPS, islandFeatureHeight,
  scatterTreeSpots, findSafeSpotNear, MAX_SLOPE, terraceStep,
  ISLAND_VILLAGE_STYLE, islandBuildings, islandLadders, islandPropSpots,
  islandRockSpots, villageObstacleCircles, buildingObstacleCircles,
  waterAt, findCastTarget, inPond, POND_LOCAL, PLAZA_LOCAL, WALK_LOCAL,
  validateSavedPosition, POND_WATER_Y, ISLAND_SCALE, CENTER_SPREAD, WORLD_VER,
  SEA_BOUNDS, FLY_BOUNDS, DOCK_LOCAL, BOAT_LOCAL, PORTAL_LOCAL,
  LAYOUT_K, MERCHANT_LOCAL, DISEMBARK_LOCAL, PLAZA_POINT_LOCAL,
  PORTAL_ARRIVAL_LOCAL, OBSTACLES_LOCAL, MAX_MOVE_SPEED,
  DEEP_ISLAND, WHIRLPOOL, DEEP_ALTAR, inDeepZone,
  STONE_RATE, ENCHANTS, rollEnchant, enchantEffects, sanitizeEnchantRef,
  get OBSTACLES() { return OBSTACLES; },
  authConfig, signSession, verifySession, validateSaveData,
  walletSell, walletBuy, walletInit, walletView, memoryStore, BAG_MAX,
  normalizeAngle,
  weatherAt, WEATHERS, npcDefs, ABYSS_ISLAND, ABYSS_VORTEX, ABYSS_FISH,
  islandUnlockProgress, unlockConditionLabel, unlockSummaryText,
  portalPoint, portalArrivalPoint, isPortalIsland, hasPortal,
  getUnlockState, refreshPlayerUnlocks, ensureIslandUnlocked, islandLockedData,
  statsStore,
  emptyCatchStats, sanitizeCatchStats, MAX_ISLANDS,
  inAbyssZone, generateQuest, appraiseFee,
  APPRAISE_FROM_NONE, APPRAISE_MAX, APPRAISE_UP_RATE,
  makeFish, normalizeMutations, fishMutationEntries, mutationTotalMult,
  applyMutationsToFish, appraiseTargetPos, adminFishFromSpec, mutationCandidates,
  MUTATION_TOTAL_CAP, MUTATION_SECOND_RATE, AUTO_MUTATION_CAP,
  tideAt, TIDES, DAY_CYCLE_MS, shadowSpotAt, shadowHit,
  SHADOW_SLOT_MS, SHADOW_LUCK, SHADOW_LURE, SHADOW_RADIUS,
  SHADOW_CANDIDATES, comboXpRate, rodMastery, MASTERY_THRESHOLDS,
  rewardDefs, dailyOrders, orderReward, weekKeyAt, jstDateKey,
  buildProgress, poolExpectedValue, ACHIEVEMENTS,
  GIANT_FISH_DEF, GIANT_RADIUS, GIANT_CHANCE, giantSpotOk, pickGiantSpot,
  publicGiantEvent, makeGiantFish,
};
