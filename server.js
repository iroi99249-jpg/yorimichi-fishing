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
// 島の配置（クライアントと同一）。各島は同じローカル配置（桟橋が北=-z側、広場が南）
// を平行移動したもの。船着き場は桟橋の東端、船はその沖（東の海上）に停まる。
const ISLANDS = [
  { id: 'home',      name: 'よりみち島', ox: 0,   oz: 0 },
  { id: 'yunagi',    name: '夕凪島',     ox: 80,  oz: 0 },
  { id: 'hoshikuzu', name: '星屑島',     ox: -55, oz: -75 },
];
const DOCK_LOCAL = { x: 13.5, z: 1.5 }; // 船に乗れる場所（桟橋東端）
const BOAT_LOCAL = { x: 18.5, z: -2 }; // 船の停泊位置（海上）
const DISEMBARK_LOCAL = { x: 13.5, z: 2.5 }; // 到着時に降りる場所
const islandById = (id) => ISLANDS.find((i) => i.id === id) || null;
const dockPoint = (isl) => ({ x: isl.ox + DOCK_LOCAL.x, z: isl.oz + DOCK_LOCAL.z });
const boatPoint = (isl) => ({ x: isl.ox + BOAT_LOCAL.x, z: isl.oz + BOAT_LOCAL.z });
const disembarkPoint = (isl) => ({ x: isl.ox + DISEMBARK_LOCAL.x, z: isl.oz + DISEMBARK_LOCAL.z });
// 歩行可能範囲（矩形の和集合）: 各島の桟橋 + 広場。海は歩けない（航海中を除く）。
const WALK_RECTS = [];
for (const isl of ISLANDS) {
  WALK_RECTS.push({ island: isl.id, pier: true, minX: isl.ox - 15.5, maxX: isl.ox + 15.5, minZ: isl.oz - 0.2, maxZ: isl.oz + 5 });
  WALK_RECTS.push({ island: isl.id, pier: false, minX: isl.ox - 18, maxX: isl.ox + 18, minZ: isl.oz + 5, maxZ: isl.oz + 24 });
}
const MAX_MOVE_SPEED = 8.6; // units/sec（走行7.2＋猶予）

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
function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
const HOOK_WINDOW_MS = 1200;
const HOOK_GRACE_MS = 300;
const BITE_MIN_MS = Number(process.env.FISHING_BITE_MIN_MS || 2500);
const BITE_MAX_MS = Number(process.env.FISHING_BITE_MAX_MS || 7000);
const BODY_LIMIT = 4096;

// 魚テーブル: [名前, 基本価格, 出現重み, 最小cm, 最大cm, レアリティ, 重さ係数]
// 重さkg = 係数 × (size/100)^3（タイ45cm≈1.5kg、マグロ150cm≈54kg）
// よりみち島は既存Discord釣りと同一。夕凪島は期待値約1.9倍、星屑島は約3倍に調整。
const FISH_POOLS = {
  home: [
    ['長靴', 5, 8, 20, 30, 'コモン', 8],
    ['イワシ', 15, 22, 10, 20, 'コモン', 14],
    ['アジ', 20, 20, 15, 30, 'コモン', 14],
    ['サバ', 25, 16, 20, 40, 'アンコモン', 15],
    ['イカ', 40, 10, 20, 45, 'アンコモン', 10],
    ['カニ', 60, 8, 10, 25, 'アンコモン', 45],
    ['フグ', 70, 6, 20, 40, 'レア', 13],
    ['タイ', 90, 5, 30, 60, 'レア', 16],
    ['ヒラメ', 100, 3, 40, 80, 'レア', 16],
    ['タコ', 120, 1.5, 30, 70, 'エピック', 16],
    ['マグロ', 350, 0.4, 100, 200, 'レジェンダリー', 16],
    ['金の魚', 1000, 0.08, 20, 30, 'ミシック', 14],
    ['伝説のクマ魚', 5000, 0.02, 50, 50, 'シークレット', 20],
  ],
  yunagi: [
    ['カサゴ', 30, 22, 15, 30, 'アンコモン', 15],
    ['メバル', 38, 19, 15, 28, 'アンコモン', 14],
    ['アカハタ', 55, 14, 25, 45, 'レア', 16],
    ['シマアジ', 85, 10, 25, 50, 'レア', 15],
    ['アオリイカ', 120, 7, 25, 50, 'エピック', 10],
    ['カンパチ', 170, 4.5, 50, 90, 'エピック', 16],
    ['キンメダイ', 260, 2, 30, 50, 'レジェンダリー', 15],
    ['夕凪タイ', 600, 0.5, 40, 70, 'ミシック', 16],
  ],
  hoshikuzu: [
    ['メンダコ', 40, 20, 15, 25, 'アンコモン', 10],
    ['アンコウ', 60, 16, 40, 80, 'レア', 18],
    ['デメニギス', 95, 12, 15, 25, 'エピック', 12],
    ['リュウグウノツカイ', 170, 7, 150, 300, 'エピック', 5],
    ['ダイオウイカ', 300, 4, 200, 350, 'レジェンダリー', 6],
    ['シーラカンス', 480, 2, 120, 180, 'ミシック', 16],
    ['星屑クマ魚', 3500, 0.15, 50, 50, 'シークレット', 20],
  ],
};
const FISH = [...FISH_POOLS.home, ...FISH_POOLS.yunagi, ...FISH_POOLS.hoshikuzu];
// 変異（旧・品種）: [名前, 価格倍率, 出現重み%]
const VARIANTS = [
  ['なし', 1.0, 68],
  ['良型', 1.5, 20],
  ['大物', 2.5, 7],
  ['発光', 3.0, 2.5],
  ['黄金', 5.0, 2],
  ['虹色', 10.0, 0.5],
];
// 竿カタログ（独自名称）: luck=レア魚の出やすさ / lure=アタリ短縮 /
// control=リールバー幅 / resilience=進捗の減りにくさ / maxKg=耐荷重
const RODS = {
  wood:   { name: '木の竿',       price: 0,    level: 1,  luck: 0,  lure: 0,  control: 0,  resilience: 0,  maxKg: 10 },
  bamboo: { name: '竹の竿',       price: 300,  level: 2,  luck: 10, lure: 10, control: 5,  resilience: 6,  maxKg: 25 },
  carbon: { name: 'カーボン竿',   price: 800,  level: 4,  luck: 25, lure: 20, control: 10, resilience: 12, maxKg: 60 },
  sky:    { name: '水色の竿',     price: 2000, level: 7,  luck: 45, lure: 35, control: 18, resilience: 22, maxKg: 150 },
  kuma:   { name: '伝説のクマ竿', price: 5000, level: 10, luck: 80, lure: 50, control: 28, resilience: 35, maxKg: 999 },
};
// 餌カタログ（1個あたりの価格。購入は5個単位）
const BAITS = {
  worm:   { name: 'ミミズ',       price: 10, luck: 10, lure: 0,  resilience: 0 },
  shrimp: { name: 'エビ',         price: 25, luck: 0,  lure: 15, resilience: 0 },
  squid:  { name: 'イカの切り身', price: 60, luck: 25, lure: 0,  resilience: 10 },
};
// 船カタログ: 安い船は遅く、高い船は速い（speed=units/sec）
// よりみち島→夕凪島は80units: 木約19秒／モーター約10秒／ジェット約6.4秒
const BOATS = {
  woodboat: { name: '木のボート',     price: 500,  speed: 4.2 },
  motor:    { name: 'モーターボート', price: 2000, speed: 8 },
  jet:      { name: '水色ジェット',   price: 6000, speed: 12.5 },
};
// テスト用に航海を速くする倍率（通常1）
const BOAT_SPEED_MULT = Math.max(0.1, Number(process.env.FISHING_BOAT_SPEED_MULT || 1) || 1);
function validRodId(id) { return Object.prototype.hasOwnProperty.call(RODS, id) ? id : 'wood'; }
function validBaitId(id) { return Object.prototype.hasOwnProperty.call(BAITS, id) ? id : null; }
function validBoatId(id) { return Object.prototype.hasOwnProperty.call(BOATS, id) ? id : null; }
function validLevel(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(1, Math.min(99, n)) : 1;
}
const COLORS = [
  '#55D6F5', '#FF8FA3', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D',
  '#63E6BE', '#F783AC', '#74C0FC', '#E599F7', '#A9E34B', '#FFC078',
];
const STAMPS = ['👍', '🎣', '🎉', '😆', '👏', '🐟', '✨', '💦'];

function drawFish(luck = 0, islandId = 'home') {
  const pool = FISH_POOLS[islandId] || FISH_POOLS.home;
  const luckMult = 1 + Math.max(0, luck) / 100;
  // Luckは基本価格90以上の魚（レア以上）の出現重みに乗算
  const weights = pool.map((f) => f[2] * (f[1] >= 90 ? luckMult : 1));
  const totalW = weights.reduce((sum, w) => sum + w, 0);
  let r = Math.random() * totalW;
  let fish = pool[0];
  for (let i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) { fish = pool[i]; break; } }
  const [name, value, , lo, hi, rarity, weightCoef] = fish;
  const size = lo + Math.floor(Math.random() * (hi - lo + 1));
  const totalV = VARIANTS.reduce((sum, v) => sum + v[2], 0);
  let rv = Math.random() * totalV;
  let variant = VARIANTS[0];
  for (const v of VARIANTS) { rv -= v[2]; if (rv <= 0) { variant = v; break; } }
  const sizeFactor = 0.7 + ((size - lo) / Math.max(1, hi - lo)) * 0.9;
  const price = Math.max(1, Math.round(value * sizeFactor * variant[1]));
  const weightKg = Math.max(0.01, Math.round(weightCoef * (size / 100) ** 3 * 1000) / 1000);
  const xp = Math.round(5 + price / 20);
  return {
    name, value, size, sizeFactor: Math.round(sizeFactor * 100) / 100,
    rarity, weightKg, xp,
    variant: variant[0], variantMult: variant[1],
    mutation: variant[0], mutationMult: variant[1],
    price,
  };
}

// 魚の強さ（リール戦の難しさと最低所要時間）。価格とサイズで決まる。
function fishPower(fish) {
  const p = Math.min(3, fish.price / 250) + Math.min(1, fish.size / 120);
  return Math.round(p * 100) / 100; // 0〜4程度
}
function minReelMs(fish) {
  return Math.round(1500 + fishPower(fish) * 1200);
}
// レアリティの段階（リール難易度用。魚名は伏せてティア数値だけクライアントへ渡す）
const RARITY_TIER = {
  'コモン': 0, 'アンコモン': 1, 'レア': 2, 'エピック': 3,
  'レジェンダリー': 4, 'ミシック': 5, 'シークレット': 6,
};
const MAX_REEL_MS = 60000;

const players = new Map(); // id -> player
// 別端末入室で切断した旧プレイヤーの記録（id -> {token, message, expiresAt}）。
// kickedイベントがクライアントに届く前にSSE切断のonerrorが走ると、
// heartbeat 401→自動再入室→相手を切断、の奪い合いループになるため、
// 切断済みIDへのactionには通常401ではなく切断理由つき409を返して止める。
const kickedPlayers = new Map();
const KICKED_TTL_MS = 5 * 60 * 1000;
const KICKED_SSE_GRACE_MS = 500; // kicked送信後SSEを閉じるまでの猶予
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
    x: p.x, z: p.z, rotY: p.rotY, moving: !!p.moving, running: !!p.running,
    state: p.state, bobber: p.bobber || null,
    rodId: p.rodId || 'wood', level: p.level || 1,
    boatId: p.boatId || null,
    island: hit ? hit.island.id : null,
    sailing: p.sailing ? {
      boatId: p.sailing.boatId, fromIsland: p.sailing.fromIsland,
      toIsland: p.sailing.toIsland, from: p.sailing.from, to: p.sailing.to,
      startAt: p.sailing.startAt, endsAt: p.sailing.endsAt,
    } : null,
  };
}

// スペクテーター中の管理者は人数に含めない
function visibleCount() {
  let n = 0;
  for (const p of players.values()) if (!p.spectator) n++;
  return n;
}
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  // スペクテーター本人のイベント（state/move等）は他者へ流さない。
  // チャットだけは仕様通り全員に見える。
  const actorId = data && (data.id || (data.player && data.player.id));
  const actor = actorId ? players.get(actorId) : null;
  for (const p of players.values()) {
    if (actor && actor.spectator && event !== 'chat' && p.id !== actor.id) continue;
    if (p.sse) { try { p.sse.write(payload); } catch (_) { /* ignore */ } }
  }
}
// 本人以外へ配信（スペクテーター開始時の「消えた」通知など）
function broadcastOthers(except, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const p of players.values()) {
    if (p.id === except.id) continue;
    if (p.sse) { try { p.sse.write(payload); } catch (_) { /* ignore */ } }
  }
}
function sendTo(p, event, data) {
  if (p.sse) {
    try { p.sse.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
  }
}

function clearTimers(p) {
  if (p.biteTimer) clearTimeout(p.biteTimer);
  if (p.escapeTimer) clearTimeout(p.escapeTimer);
  if (p.reelTimer) clearTimeout(p.reelTimer);
  p.biteTimer = p.escapeTimer = p.reelTimer = null;
}

// 航海の終了（到着タイマー／到着申告のどちらでも一度だけ）
function finishSail(p) {
  if (!p.sailing) return false;
  const dest = islandById(p.sailing.toIsland);
  if (p.sailTimer) clearTimeout(p.sailTimer);
  p.sailTimer = null;
  p.sailing = null;
  p.moving = false;
  p.running = false;
  if (dest) {
    const spot = disembarkPoint(dest);
    p.x = spot.x; p.z = spot.z;
  }
  p.lastMoveAt = Date.now();
  broadcast('sail_arrive', { id: p.id, island: dest ? dest.id : null, x: p.x, z: p.z });
  broadcast('state', publicPlayer(p));
  return true;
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
}

function escape(p, reason) {
  setIdle(p);
  broadcast('escape', { id: p.id, reason });
  broadcast('state', publicPlayer(p));
}

// アタリタイマーを p.biteAt に合わせて（再）設定する。Shakeの前倒しでも使う
function scheduleBite(p) {
  if (p.biteTimer) clearTimeout(p.biteTimer);
  const delay = Math.max(0, p.biteAt - Date.now());
  p.biteTimer = setTimeout(() => {
    if (p.state !== 'waiting' || !players.has(p.id)) return;
    p.state = 'bite';
    broadcast('bite', { id: p.id });
    broadcast('state', publicPlayer(p));
    p.escapeTimer = setTimeout(() => {
      if (p.state === 'bite' && players.has(p.id)) escape(p, 'late');
    }, HOOK_WINDOW_MS + HOOK_GRACE_MS);
  }, delay);
}

function removePlayer(p, silent, replaced) {
  clearTimers(p);
  if (p.sailTimer) clearTimeout(p.sailTimer);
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
// 釣り中・航海中でもタイマーを止めてから消すので、ウキや船の表示は
// 他クライアント側でアバターごと消え、残らない。
function kickPlayer(p) {
  const message = '別の端末でログインしたため切断されました';
  kickedPlayers.set(p.id, {
    token: p.token, message, expiresAt: Date.now() + KICKED_TTL_MS,
  });
  sendTo(p, 'kicked', { reason: 'another_device', message });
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
    const idleMs = now - p.lastSeen;
    if (!p.sse && idleMs > 20000) removePlayer(p);
    else if (idleMs > 90000) removePlayer(p);
  }
}, 5000).unref();

// SSEハートビート
setInterval(() => {
  for (const p of players.values()) {
    if (p.sse) { try { p.sse.write(': ping\n\n'); } catch (_) {} }
  }
}, 15000).unref();

function rateOk(p, key, intervalMs) {
  const now = Date.now();
  if (now - (p.rate[key] || 0) < intervalMs) return false;
  p.rate[key] = now;
  return true;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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
    return { id: data.id, name: sanitizeText(data.name, 32) || 'ゲスト' };
  } catch (_) {
    return null;
  }
}

function sessionUser(req) {
  const cfg = authConfig();
  if (!cfg.configured) return null;
  return verifySession(parseCookies(req)[SESSION_COOKIE], cfg.sessionSecret);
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
const MIGRATION_COINS_MAX = 1000000; // 旧Webコイン合算の sanity 上限

function coinSyncSecret() {
  return (process.env.COIN_SYNC_SECRET || '').trim();
}
function walletStoreKind(cfg) {
  if ((process.env.FISHING_WALLET_STORE || '').trim() === 'memory') return 'memory';
  return cfg.configured ? 'turso' : null;
}

// ---- インメモリストア（テスト専用） ----
const memoryWalletStore = {
  wallets: new Map(), // discord_id -> row
  ledger: new Map(), // tx_id -> entry
  bag: new Map(), // id -> record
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
  async markSold(uid, ids) {
    for (const id of ids) {
      const rec = memoryWalletStore.bag.get(id);
      if (rec && rec.discord_id === uid && !rec.sold_at) rec.sold_at = Date.now();
    }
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
                last_sync_at, updated_at
         FROM fishing_wallets WHERE discord_id = ?`, [user.id]);
      const r = out.rows[0];
      return {
        discord_id: r[0], name: r[1], confirmed_balance: r[2],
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
    async markSold(uid, ids) {
      for (const id of ids) {
        await exec(
          `UPDATE fishing_bag SET sold_at = ?
           WHERE id = ? AND discord_id = ? AND sold_at IS NULL`,
          [Date.now(), id, uid]);
      }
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
             (discord_id, name, confirmed_balance, last_sync_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(discord_id) DO UPDATE SET
             name = COALESCE(excluded.name, fishing_wallets.name),
             confirmed_balance = excluded.confirmed_balance,
             last_sync_at = excluded.last_sync_at,
             updated_at = excluded.updated_at`,
          [u.id, u.name || null, u.balance, now, now]);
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
  return {
    id: rec.id, name: f.name, rarity: f.rarity,
    mutation: f.mutation || f.variant, mutationMult: f.mutationMult || f.variantMult,
    variant: f.variant, variantMult: f.variantMult,
    size: f.size, sizeFactor: f.sizeFactor, value: f.value,
    weightKg: f.weightKg, price: rec.price, at: rec.created_at,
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
async function storedTxResult(store, txId, uid) {
  if (!txId) return null;
  const tx = await store.getTx(txId);
  if (!tx || tx.discord_id !== uid || !tx.result_json) return null;
  try {
    const result = JSON.parse(tx.result_json);
    return { ...result, duplicate: true };
  } catch (_) { return null; }
}

// 売却：サーバー記録のある魚だけ。金額は記録時のサーバー計算価格。
async function walletSell(store, user, body) {
  const txId = validTxId(body.txId) || ('sell:' + crypto.randomBytes(8).toString('hex'));
  return withWalletLock(user.id, async () => {
    const dup = await storedTxResult(store, txId, user.id);
    if (dup) return { status: 200, data: dup };
    const bag = await store.listBag(user.id);
    let targets;
    if (body.all === true) {
      targets = bag;
    } else if (Array.isArray(body.fishIds) && body.fishIds.length) {
      const ids = [...new Set(body.fishIds.filter((x) => typeof x === 'string'))];
      targets = ids.map((id) => bag.find((r) => r.id === id));
      if (targets.some((t) => !t)) {
        return { status: 400, data: { ok: false, error: '記録のない魚は売れないよ' } };
      }
    } else {
      return { status: 400, data: { ok: false, error: '売る魚が指定されていない' } };
    }
    if (!targets.length) {
      return { status: 400, data: { ok: false, error: 'バッグは空っぽだよ' } };
    }
    const total = targets.reduce((sum, r) => sum + r.price, 0);
    const before = await walletView(store, user);
    await store.markSold(user.id, targets.map((r) => r.id));
    const names = targets.slice(0, 3).map((r) => (r.fish && r.fish.name) || '魚').join('・');
    const detail = targets.length > 3 ? `${names}ほか${targets.length}匹` : `${names} ${targets.length}匹`;
    const result = {
      ...before, balance: before.balance + total,
      pendingDelta: before.pendingDelta + total,
      bag: before.bag.filter((f) => !targets.some((r) => r.id === f.id)),
      soldTotal: total, soldCount: targets.length, txId,
    };
    await store.insertLedger({
      tx_id: txId, discord_id: user.id, delta: total, kind: 'sell',
      detail, created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    return { status: 200, data: result };
  });
}

// 購入：価格はサーバーカタログで決める。残高不足なら成立しない。
async function walletBuy(store, user, body) {
  const txId = validTxId(body.txId) || ('buy:' + crypto.randomBytes(8).toString('hex'));
  return withWalletLock(user.id, async () => {
    const dup = await storedTxResult(store, txId, user.id);
    if (dup) return { status: 200, data: dup };
    const kind = body.kind;
    const itemId = typeof body.itemId === 'string' ? body.itemId : '';
    let price = null;
    let detail = '';
    if (kind === 'rod' && RODS[itemId]) {
      price = RODS[itemId].price; detail = RODS[itemId].name;
    } else if (kind === 'boat' && BOATS[itemId]) {
      price = BOATS[itemId].price; detail = BOATS[itemId].name;
    } else if (kind === 'bait' && BAITS[itemId]) {
      const packs = Math.max(1, Math.min(20, Math.floor(Number(body.packs) || 1)));
      price = BAITS[itemId].price * 5 * packs;
      detail = `${BAITS[itemId].name}×${packs * 5}`;
    }
    if (price === null || price <= 0) {
      return { status: 400, data: { ok: false, error: '買えない商品だよ' } };
    }
    const before = await walletView(store, user);
    if (before.balance < price) {
      return {
        status: 400,
        data: {
          ok: false, error: 'コインが足りないよ',
          balance: before.balance, price,
        },
      };
    }
    const result = {
      ...before, balance: before.balance - price,
      pendingDelta: before.pendingDelta - price,
      spent: price, txId,
    };
    await store.insertLedger({
      tx_id: txId, discord_id: user.id, delta: -price, kind: 'buy',
      detail, created_at: Date.now(), synced_at: null,
      result_json: JSON.stringify(result),
    });
    return { status: 200, data: result };
  });
}

// 旧Webコイン＋旧バッグの初回移行（一度だけ。二重合算は台帳IDと
// migrated_at の両方で防ぐ）。魚はカタログで検証し、価格は上限で抑える。
async function walletInit(store, user, body) {
  return withWalletLock(user.id, async () => {
    const w = await store.getWallet(user);
    if (w.migrated_at) {
      const view = await walletView(store, user);
      return { status: 200, data: { ...view, migratedAlready: true } };
    }
    let coins = Math.floor(Number(body.legacyCoins) || 0);
    if (!Number.isFinite(coins) || coins < 0) coins = 0;
    coins = Math.min(coins, MIGRATION_COINS_MAX);
    const legacyBag = Array.isArray(body.legacyBag) ? body.legacyBag.slice(0, BAG_MAX) : [];
    let movedFish = 0;
    for (const raw of legacyBag) {
      if (!raw || typeof raw !== 'object') continue;
      const cat = FISH.find((f) => f[0] === raw.name);
      if (!cat) continue;
      const maxPrice = Math.ceil(cat[1] * 1.6 * 10);
      const price = Math.max(1, Math.min(maxPrice, Math.floor(Number(raw.price) || 0)));
      if (!price) continue;
      const fish = {
        name: cat[0], value: cat[1], rarity: cat[5],
        size: Math.max(cat[3], Math.min(cat[4], Math.floor(Number(raw.size) || cat[3]))),
        sizeFactor: Number(raw.sizeFactor) || 1,
        weightKg: Number(raw.weightKg) || 0.1,
        variant: sanitizeText(raw.variant || raw.mutation || 'なし', 8) || 'なし',
        variantMult: Number(raw.variantMult || raw.mutationMult) || 1,
        mutation: sanitizeText(raw.mutation || raw.variant || 'なし', 8) || 'なし',
        mutationMult: Number(raw.mutationMult || raw.variantMult) || 1,
        price,
      };
      const rec = await store.addBag(user.id, fish);
      if (!rec) break; // バッグ満杯
      movedFish++;
    }
    if (coins > 0) {
      await store.insertLedger({
        tx_id: 'migrate:' + user.id, discord_id: user.id, delta: coins,
        kind: 'migrate', detail: '旧Webコイン合算',
        created_at: Date.now(), synced_at: null, result_json: null,
      });
    }
    await store.setMigrated(user.id, Date.now());
    const view = await walletView(store, user);
    return {
      status: 200,
      data: { ...view, migratedCoins: coins, migratedFish: movedFish },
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

// セーブJSONの検証（主要フィールドの型チェック程度）
function validateSaveData(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  for (const key of ['coins', 'xp', 'level', 'count', 'updatedAt', 'version']) {
    if (v[key] !== undefined && !Number.isFinite(v[key])) return false;
  }
  for (const key of ['ownedRods', 'ownedBoats', 'bag']) {
    if (v[key] !== undefined && !Array.isArray(v[key])) return false;
  }
  for (const key of ['baitStock', 'book']) {
    if (v[key] !== undefined
      && (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key]))) return false;
  }
  for (const key of ['rodId', 'boatId', 'baitId']) {
    if (v[key] !== undefined && v[key] !== null && typeof v[key] !== 'string') return false;
  }
  return true;
}

const indexHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(indexHtml());
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, players: visibleCount() });
    }

    // ---- Discordログイン＋アカウント保存 ----
    if (req.method === 'GET' && url.pathname === '/api/me') {
      const cfg = authConfig();
      return sendJson(res, 200, {
        ok: true, configured: cfg.configured,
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
      res.writeHead(302, {
        Location: 'https://discord.com/oauth2/authorize?' + params.toString(),
        'Set-Cookie': cookieHeader(STATE_COOKIE, state, 600, secure),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord/callback') {
      const cfg = authConfig();
      const { origin, secure } = requestOrigin(req);
      const fail = (reason) => {
        console.error('discord auth failed:', reason || 'unknown');
        res.writeHead(302, {
          Location: '/?auth=error&reason=' + encodeURIComponent(reason || 'unknown'),
          'Set-Cookie': cookieHeader(STATE_COOKIE, '', 0, secure),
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
          Location: '/?auth=ok',
          'Set-Cookie': [
            cookieHeader(SESSION_COOKIE, signSession(user, cfg.sessionSecret),
              Math.floor(SESSION_TTL_MS / 1000), secure),
            cookieHeader(STATE_COOKIE, '', 0, secure),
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

    if (req.method === 'POST' && url.pathname === '/auth/logout') {
      const { secure } = requestOrigin(req);
      res.setHeader('Set-Cookie', cookieHeader(SESSION_COOKIE, '', 0, secure));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/save') {
      const cfg = authConfig();
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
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
        return sendJson(res, 200, { ok: true, updatedAt });
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: '保存できませんでした' });
      }
    }

    // ---- コイン統一（財布・売却・購入・Bot同期） ----
    if (url.pathname.startsWith('/api/wallet') || url.pathname.startsWith('/api/coin-sync')) {
      const cfg = authConfig();
      const store = walletStore(cfg);
      if (url.pathname.startsWith('/api/coin-sync')) {
        const auth = coinSyncAuth(req);
        if (auth === 'unconfigured') {
          return sendJson(res, 503, { ok: false, error: 'コイン同期は未設定です' });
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
      // /api/wallet* はログイン必須
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) return sendJson(res, 401, { ok: false, error: 'ログインが必要です' });
      // スペクテーター中は売却・購入不可（サーバーでも拒否）
      if ((url.pathname === '/api/wallet/sell' || url.pathname === '/api/wallet/buy')
          && [...players.values()].some((q) => q.discordId === user.id && q.spectator)) {
        return sendJson(res, 409, { ok: false, error: 'スペクテーター中は売買できない' });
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
          const out = await walletBuy(store, user, body || {});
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
        // スペクテーターは本人以外に見せない
        players: [...players.values()]
          .filter((q) => !q.spectator || q.id === p.id).map(publicPlayer),
        feed, chat: chatLog, count: visibleCount(),
      });
      req.on('close', () => {
        if (p.sse === res) p.sse = null;
        p.lastSeen = Date.now();
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/join') {
      const body = await readBody(req);
      // 認証設定済み環境ではログイン必須。名前はクライアント申告を使わず
      // セッションのDiscord表示名で固定する（改変クライアントでの迂回防止）。
      const cfg = authConfig();
      const session = cfg.configured ? sessionUser(req) : null;
      if (cfg.configured && !session) {
        return sendJson(res, 401, { ok: false, error: 'Discordログインが必要です' });
      }
      // 同じDiscordアカウントの既存プレイヤー（別端末・別タブ）は
      // 新規入室で置き換えて切断する。同一人物が2体表示されるのを防ぐ。
      const olds = session
        ? [...players.values()].filter((q) => q.discordId === session.id)
        : [];
      if (visibleCount() - olds.filter((q) => !q.spectator).length >= MAX_PLAYERS) {
        return sendJson(res, 503, { ok: false, error: '桟橋がいっぱいです（30人まで）' });
      }
      for (const old of olds) kickPlayer(old);
      let name = session
        ? (sanitizeText(session.name, 32) || 'ゲスト')
        : sanitizeText(body.name, 12);
      if (!name) name = 'ゲスト' + Math.floor(100 + Math.random() * 900);
      const used = new Set([...players.values()].map((q) => q.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[Math.floor(Math.random() * COLORS.length)];
      // 広場の空いている場所に立たせる（海と桟橋が見える位置、海向き）
      let x = 0, z = 8.5;
      for (let i = 0; i < 40; i++) {
        const cx = Math.round((Math.random() * 20 - 10) * 10) / 10;
        const cz = Math.round((7 + Math.random() * 4) * 10) / 10;
        x = cx; z = cz;
        if ([...players.values()].every((q) => Math.hypot(q.x - cx, q.z - cz) > 1.8)) break;
      }
      const p = {
        id: crypto.randomBytes(6).toString('hex'),
        token: crypto.randomBytes(16).toString('hex'),
        // Discord IDは同一アカウントの二重入室防止用。publicPlayerには
        // 含めないので、snapshot等の配信でクライアントへは公開されない。
        discordId: session ? session.id : null,
        name, color, x, z, rotY: 0, moving: false, running: false,
        state: 'idle', fish: null, bobber: null,
        rodId: validRodId(body.rodId), level: validLevel(body.level), shakeCount: 0,
        boatId: validBoatId(body.boatId), sailing: null, sailTimer: null, spectator: false,
        biteAt: 0, hookAt: 0, sse: null, lastSeen: Date.now(),
        lastMoveAt: Date.now(), rate: {},
        biteTimer: null, escapeTimer: null, reelTimer: null,
      };
      players.set(p.id, p);
      broadcast('join', { player: publicPlayer(p), count: visibleCount() });
      return sendJson(res, 200, {
        ok: true, playerId: p.id, token: p.token, name: p.name, color: p.color,
        x: p.x, z: p.z, rotY: p.rotY, rodId: p.rodId, level: p.level,
        boatId: p.boatId, island: 'home',
        isAdmin: p.discordId === ADMIN_DISCORD_ID,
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

      if (type === 'heartbeat') return sendJson(res, 200, { ok: true });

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
          if (p.state !== 'idle' || p.sailing) {
            return sendJson(res, 409, { ok: false, error: '釣り・航海中はスペクテーターになれない' });
          }
          if (!p.spectator) {
            p.spectator = true;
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
          broadcast('join', { player: publicPlayer(p), count: visibleCount(), silent: true });
        }
        return sendJson(res, 200, { ok: true, spectator: false, count: visibleCount() });
      }

      if (type === 'move') {
        if (p.spectator) return sendJson(res, 200, { ok: true, spectator: true });
        const x = Number(body.x);
        const z = Number(body.z);
        const rotY = Number(body.rotY);
        if (!Number.isFinite(x) || !Number.isFinite(z)) {
          return sendJson(res, 400, { ok: false, error: 'bad position' });
        }
        if (p.state !== 'idle') {
          return sendJson(res, 409, { ok: false, error: 'fishing' });
        }
        if (!rateOk(p, 'move', 40)) return sendJson(res, 200, { ok: true, dropped: true });
        const now = Date.now();
        const dt = Math.max(0.05, Math.min(0.35, (now - p.lastMoveAt) / 1000));
        if (p.sailing) {
          // 航海中は海上の移動を許可。航路（出発→到着の線分）の近くにクランプし、
          // 船の速度＋猶予を上限にする（歩行速度上限では止まらない）
          if (now >= p.sailing.endsAt + 3000) {
            finishSail(p); // 到着時刻を過ぎたらサーバー側で上陸させる
            return sendJson(res, 200, { ok: true, x: p.x, z: p.z, rotY: p.rotY, arrived: true });
          }
          const { from, to } = p.sailing;
          const vx = to.x - from.x, vz = to.z - from.z;
          const len2 = vx * vx + vz * vz || 1;
          const t = Math.max(0, Math.min(1, ((x - from.x) * vx + (z - from.z) * vz) / len2));
          const target = { x: from.x + vx * t, z: from.z + vz * t };
          let dx = target.x - p.x;
          let dz = target.z - p.z;
          const dist = Math.hypot(dx, dz);
          const boatSpeed = BOATS[p.sailing.boatId].speed * BOAT_SPEED_MULT;
          const maxDist = boatSpeed * 1.4 * dt + 0.8;
          if (dist > maxDist) { dx *= maxDist / dist; dz *= maxDist / dist; }
          p.x = Math.round((p.x + dx) * 100) / 100;
          p.z = Math.round((p.z + dz) * 100) / 100;
          if (Number.isFinite(rotY)) p.rotY = Math.round(normalizeAngle(rotY) * 1000) / 1000;
          p.moving = true;
          p.running = false;
          p.lastMoveAt = now;
          broadcast('move', {
            id: p.id, x: p.x, z: p.z, rotY: p.rotY,
            moving: true, running: false, rodId: p.rodId, level: p.level,
            boatId: p.boatId, sailing: true,
          });
          return sendJson(res, 200, { ok: true, x: p.x, z: p.z, rotY: p.rotY, sailing: true });
        }
        // 歩行可能範囲へクランプし、最大速度でテレポートを防ぐ
        const target = clampToWalkArea(x, z);
        let dx = target.x - p.x;
        let dz = target.z - p.z;
        const dist = Math.hypot(dx, dz);
        const maxDist = MAX_MOVE_SPEED * dt + 0.6;
        if (dist > maxDist) {
          dx *= maxDist / dist;
          dz *= maxDist / dist;
        }
        const next = clampToWalkArea(p.x + dx, p.z + dz);
        p.x = Math.round(next.x * 100) / 100;
        p.z = Math.round(next.z * 100) / 100;
        if (Number.isFinite(rotY)) {
          p.rotY = Math.round(normalizeAngle(rotY) * 1000) / 1000;
        }
        if (body.rodId !== undefined) p.rodId = validRodId(body.rodId);
        if (body.level !== undefined) p.level = validLevel(body.level);
        if (body.boatId !== undefined) p.boatId = validBoatId(body.boatId);
        p.moving = body.moving === true;
        p.running = body.running === true && p.moving;
        p.lastMoveAt = now;
        broadcast('move', {
          id: p.id, x: p.x, z: p.z, rotY: p.rotY,
          moving: p.moving, running: p.running, rodId: p.rodId, level: p.level,
          boatId: p.boatId, sailing: false,
        });
        return sendJson(res, 200, { ok: true, x: p.x, z: p.z, rotY: p.rotY });
      }

      if (type === 'sail') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は船に乗れない' });
        // 船で別の島へ。現在地の島は位置からサーバーが判定する。
        // 船の所有チェックはクライアント保存のため行わない（竿と同じ扱い）。
        if (p.state !== 'idle' || p.sailing) {
          return sendJson(res, 409, { ok: false, error: 'いまは船に乗れない' });
        }
        const dest = islandById(body.toIsland);
        const boatId = validBoatId(body.boatId);
        if (!dest) return sendJson(res, 400, { ok: false, error: '行き先が分からない' });
        if (!boatId) return sendJson(res, 400, { ok: false, error: '船を持っていない' });
        const hit = islandAt(p.x, p.z);
        if (!hit) return sendJson(res, 409, { ok: false, error: '船着き場へ行こう' });
        const fromIsland = hit.island;
        if (dest.id === fromIsland.id) {
          return sendJson(res, 409, { ok: false, error: 'そこは今いる島だよ' });
        }
        const dock = dockPoint(fromIsland);
        if (Math.hypot(p.x - dock.x, p.z - dock.z) > 4.5) {
          return sendJson(res, 409, { ok: false, error: '桟橋の船着き場へ行こう' });
        }
        if (!rateOk(p, 'sail', 1000)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        const from = boatPoint(fromIsland);
        const to = boatPoint(dest);
        const dist = Math.hypot(to.x - from.x, to.z - from.z);
        const durationMs = Math.round(dist / (BOATS[boatId].speed * BOAT_SPEED_MULT) * 1000);
        const startAt = Date.now();
        p.boatId = boatId;
        p.sailing = {
          boatId, fromIsland: fromIsland.id, toIsland: dest.id,
          from, to, startAt, endsAt: startAt + durationMs, durationMs,
        };
        p.x = from.x; p.z = from.z;
        p.rotY = Math.round(normalizeAngle(Math.atan2(-(to.x - from.x), -(to.z - from.z))) * 1000) / 1000;
        p.moving = true;
        p.running = false;
        p.lastMoveAt = startAt;
        p.sailTimer = setTimeout(() => {
          if (players.has(p.id)) finishSail(p);
        }, durationMs + 400);
        const info = {
          id: p.id, boatId, fromIsland: fromIsland.id, toIsland: dest.id,
          from, to, startAt, endsAt: p.sailing.endsAt, durationMs,
        };
        broadcast('sail', info);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, ...info });
      }

      if (type === 'sail_arrive') {
        // クライアントの到着申告（到着時刻の少し前からは受け付ける）
        if (!p.sailing) return sendJson(res, 200, { ok: true, arrived: false });
        if (Date.now() < p.sailing.endsAt - 600) {
          return sendJson(res, 409, { ok: false, error: 'まだ航海中' });
        }
        finishSail(p);
        return sendJson(res, 200, { ok: true, arrived: true, x: p.x, z: p.z });
      }

      if (type === 'profile') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は変更できない' });
        // 装備竿・レベル・船の同期（所有チェックはクライアント保存のため行わない）
        if (body.rodId !== undefined) p.rodId = validRodId(body.rodId);
        if (body.level !== undefined) p.level = validLevel(body.level);
        if (body.boatId !== undefined) p.boatId = validBoatId(body.boatId);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, { ok: true, rodId: p.rodId, level: p.level, boatId: p.boatId });
      }

      if (type === 'cast') {
        if (p.spectator) return sendJson(res, 409, { ok: false, error: 'スペクテーター中は釣りができない' });
        if (p.state !== 'idle' || p.sailing) return sendJson(res, 409, { ok: false, error: 'not idle' });
        // どの島の桟橋かは位置からサーバーが判定し、その島の魚プールで抽選する
        const castIsland = islandAtPier(p.x, p.z);
        if (!castIsland) {
          return sendJson(res, 409, { ok: false, error: '桟橋へ行こう' });
        }
        if (!rateOk(p, 'cast', 800)) return sendJson(res, 429, { ok: false, error: 'too fast' });
        // 竿・餌・パワーはカタログで検証（不正IDは初期竿／餌なしにフォールバック）
        const rodId = validRodId(body.rodId);
        const baitId = validBaitId(body.baitId);
        const rod = RODS[rodId];
        const bait = baitId ? BAITS[baitId] : { luck: 0, lure: 0, resilience: 0 };
        let power = Number(body.power);
        if (!Number.isFinite(power)) power = 50;
        power = Math.max(0, Math.min(100, power));
        p.rodId = rodId;
        if (body.level !== undefined) p.level = validLevel(body.level);
        p.castRod = rod;
        p.castResilience = rod.resilience + bait.resilience;
        const luck = rod.luck + bait.luck + (power >= 75 ? 10 : 0); // 遠投ボーナス
        const lure = rod.lure + bait.lure;
        p.rotY = 0; // 海向きに直す（全島とも海は北=-z側）
        p.moving = false;
        p.running = false;
        p.fish = drawFish(luck, castIsland.id); // 秘匿抽選（クライアントには送らない）
        p.state = 'waiting';
        p.shakeCount = 0;
        // パワーでウキの距離が変わる（短距離〜遠投）
        p.bobber = {
          x: Math.round((p.x + (Math.random() * 2.4 - 1.2)) * 100) / 100,
          z: Math.round((castIsland.oz - (3.5 + (power / 100) * 7) - Math.random() * 1.2) * 100) / 100,
        };
        const baseDelay = BITE_MIN_MS + Math.random() * Math.max(0, BITE_MAX_MS - BITE_MIN_MS);
        const delay = Math.round(baseDelay * 100 / (100 + lure)); // Lureで短縮
        p.biteAt = Date.now() + delay;
        clearTimers(p);
        scheduleBite(p);
        broadcast('state', publicPlayer(p));
        return sendJson(res, 200, {
          ok: true, bobber: p.bobber, rodId, baitId, power,
          biteInMs: delay, island: castIsland.id,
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
        const want = 500 + Math.random() * 500; // 0.5〜1.0秒前倒し
        // 即時アタリにはならないよう、最低400msは残す
        const newBiteAt = Math.max(now + 400, p.biteAt - want);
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
        if (Date.now() > p.biteAt + HOOK_WINDOW_MS + HOOK_GRACE_MS) {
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
        return sendJson(res, 200, {
          ok: true, hooked: true,
          power: fishPower(p.fish), minReelMs: minReelMs(p.fish),
          tier: RARITY_TIER[p.fish.rarity] ?? 0,
          heavy: p.fish.weightKg > rod.maxKg,
          control: rod.control,
          resilience: p.castResilience || rod.resilience,
        });
      }

      if (type === 'reel_result') {
        if (p.state !== 'reeling' || !p.fish) {
          return sendJson(res, 409, { ok: false, error: 'not reeling' });
        }
        const elapsed = Date.now() - p.hookAt;
        if (body.success) {
          if (elapsed < minReelMs(p.fish) * 0.85) {
            return sendJson(res, 400, { ok: false, error: 'too fast' });
          }
          if (elapsed > MAX_REEL_MS) {
            escape(p, 'timeout');
            return sendJson(res, 200, { ok: true, caught: false, reason: 'timeout' });
          }
          const fish = p.fish;
          // コイン統一: ログイン中は釣果をサーバーバッグへ記録する
          // （売却はこの記録がある魚だけ）。満杯なら逃がす。
          // bagged=null はゲスト／財布未使用（クライアントのローカルバッグ）。
          fish.bagged = null;
          fish.bagCount = null;
          if (p.discordId) {
            const store = walletStore(authConfig());
            if (store) {
              try {
                const rec = await withWalletLock(p.discordId, () =>
                  store.addBag(p.discordId, fish));
                fish.bagged = !!rec;
                fish.bagId = rec ? rec.id : null;
                fish.bagCount = (await store.listBag(p.discordId)).length;
              } catch (_) {
                fish.bagged = false; // DB障害時は記録できず逃がす扱い
              }
            }
          }
          const entry = {
            id: p.id, name: p.name, color: p.color, fish,
            at: Date.now(),
          };
          feed.push(entry);
          if (feed.length > 20) feed.shift();
          setIdle(p);
          broadcast('catch', entry);
          broadcast('state', publicPlayer(p));
          return sendJson(res, 200, { ok: true, caught: true, fish });
        }
        escape(p, body.reason === 'break' ? 'break' : 'escaped');
        return sendJson(res, 200, { ok: true, caught: false });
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
  server.listen(PORT, () => {
    console.log(`yorimichi-fishing listening on :${PORT}`);
  });
}
module.exports = {
  server, drawFish, FISH, FISH_POOLS, VARIANTS, RODS, BAITS, BOATS, ISLANDS,
  WALK_RECTS, inWalkArea, clampToWalkArea, islandAt, islandAtPier,
  authConfig, signSession, verifySession, validateSaveData,
  walletSell, walletBuy, walletInit, walletView, memoryStore, BAG_MAX,
};
