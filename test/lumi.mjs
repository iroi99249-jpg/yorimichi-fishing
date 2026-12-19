// ルミ版モード（FISHING_MODE=lumi）のテスト。
// よりみち島1島・ルミ価格・w2セッション入室・無効機能の拒否・
// 購入/売却が台帳へルミ額で積まれること・「コイン」表記なしを検証。
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const baseEnv = { ...process.env };
for (const key of ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET',
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET',
  'AUTH_RELAY_URL', 'COIN_SYNC_SECRET', 'FISHING_WALLET_STORE',
  'FISHING_MODE']) delete baseEnv[key];

function startServer(port, extraEnv) {
  const proc = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...baseEnv, PORT: String(port), FISHING_MODE: 'lumi',
      FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '400',
      FISHING_STONE_RATE: '1', // ルミ版では石が出ないことの検証用
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  return proc;
}
async function waitHealth(base) {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return await res.json();
    } catch (_) {}
    await sleep(100);
  }
  return null;
}

// ---- 経済パラメータ（サーバーをルミ版で読み込んで厳密計算） ----
const econ = await new Promise((resolve, reject) => {
  execFile('node', ['-e', `
    const s = require('./server.js');
    const home = s.ISLANDS[0];
    const st = { species: {}, mutations: {}, claimedRewards: {},
      totalCatches: 0, mutantCatches: 0, maxSizeCm: 0 };
    console.log(JSON.stringify({
      mode: s.FISHING_MODE, islands: s.ISLANDS.length,
      seaEV: s.poolExpectedValue(home.fish),
      pondEV: s.poolExpectedValue(home.pondFish),
      secretMax: s.lumiFishPrice(90, 1, 30),
      commonMin: s.lumiFishPrice(1, 0, 1),
      appraiseFee: [s.appraiseFee(2), s.appraiseFee(90)],
      dexAll: s.rewardDefs(st).find((r) => r.id === 'dex:all').coins,
      dexHome: s.rewardDefs(st).find((r) => r.id === 'dex:home').coins,
      orders: s.dailyOrders().map((o) => o.value),
      table: s.tableName('fishing_wallets'),
      stoneRate: s.STONE_RATE,
      epicMid: s.lumiFishPrice(9, 0.5, 1),
      seaCasts: [[0, 0, Math.PI], [32, 24, Math.PI / 2],
        [0, 44, 0], [-32, 24, -Math.PI / 2]]
        .map(([x, z, r]) => (s.findCastTarget(x, z, r, 60) || {}).kind),
      savedOutside: s.validateSavedPosition(
        { island: 'yunagi', x: 325, z: 30, rotY: 0 }),
    }));
  `], { cwd: root, env: { ...baseEnv, FISHING_MODE: 'lumi' } },
  (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
});
check('ルミ版で島1つ・テーブル接頭辞・石レート0',
  econ.mode === 'lumi' && econ.islands === 1
  && econ.table === 'lumi_fishing_wallets' && econ.stoneRate === 0,
  JSON.stringify(econ));
check('魚価格期待値が想定範囲（海3.4〜4.2・池4.0〜5.0ルミ/匹）',
  econ.seaEV > 3.4 && econ.seaEV < 4.2
  && econ.pondEV > 4.0 && econ.pondEV < 5.0,
  `sea=${econ.seaEV} pond=${econ.pondEV}`);
check('エピック中サイズ9ルミ・シークレット二重変異でも経済が壊れない',
  econ.commonMin === 1 && econ.epicMid === 9
  && econ.secretMax > 90 && econ.secretMax <= 1100,
  JSON.stringify(econ));
check('鑑定料・図鑑報酬がルミ規模',
  econ.appraiseFee[0] === 1 && econ.appraiseFee[1] === 5
  && econ.dexAll === 400 && econ.dexHome >= 10 && econ.dexHome <= 30,
  JSON.stringify(econ));
check('注文対象がルミ価格帯・島外保存位置はhomeへ寄る',
  econ.orders.length === 3 && econ.orders.every((v) => v <= 24)
  && econ.savedOutside && econ.savedOutside.island === 'home',
  JSON.stringify(econ));

check('海岸4方向で海へキャストできる（向きが逆でも全方向探索）',
  econ.seaCasts.length === 4
  && econ.seaCasts.every((k) => k === 'sea'),
  JSON.stringify(econ.seaCasts));

// ---- 島縮小（約3倍配置の1/3）の回帰テスト ----
const layout = await new Promise((resolve, reject) => {
  execFile('node', ['-e', `
    const s = require('./server.js');
    const bfs = (from, band) => {
      const step = 0.5;
      const dirs = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]
        .map(([a, b]) => [a * step, b * step]);
      const key = (x, z) => Math.round(x / step) + ',' + Math.round(z / step);
      const start = [Math.round(from[0] / step) * step,
        Math.round(from[1] / step) * step];
      const seen = new Set([key(start[0], start[1])]);
      const q = [start];
      let head = 0;
      const blocked = (x, z) => !s.inWalkArea(x, z)
        || s.insideObstacle(x, z) || s.inPond(x, z) || (band && !band(x, z));
      while (head < q.length) {
        const [x, z] = q[head++];
        const h = s.terrainHeightLocal(x, z, 'home');
        for (const [dx, dz] of dirs) {
          const nx = Math.round((x + dx) * 1000) / 1000;
          const nz = Math.round((z + dz) * 1000) / 1000;
          if (seen.has(key(nx, nz)) || blocked(nx, nz)) continue;
          if (s.terrainHeightLocal(nx, nz, 'home') - h
            > s.MAX_SLOPE * Math.hypot(dx, dz) + 0.01) continue;
          seen.add(key(nx, nz));
          q.push([nx, nz]);
        }
      }
      return (tx, tz) => [...seen].some((k) => {
        const [gx, gz] = k.split(',').map(Number);
        return Math.hypot(gx * step - tx, gz * step - tz) <= 1.6;
      });
    };
    const route = bfs([0, 8.5], null);
    const band = bfs([-31, 5],
      (x, z) => x <= -27 || x >= 27 || z <= 7.5 || z >= 40.5);
    const free = (x, z) => s.inWalkArea(x, z)
      && !s.insideObstacle(x, z) && !s.inPond(x, z);
    console.log(JSON.stringify({
      layoutK: s.LAYOUT_K, islandScale: s.ISLAND_SCALE,
      worldVer: s.WORLD_VER, maxMoveSpeed: s.MAX_MOVE_SPEED,
      plaza: s.PLAZA_LOCAL, walk: s.WALK_LOCAL, pond: s.POND_LOCAL,
      merchant: s.MERCHANT_LOCAL, plazaPoint: s.PLAZA_POINT_LOCAL,
      sea: s.SEA_BOUNDS, fly: s.FLY_BOUNDS,
      buildings: s.islandBuildings('home')
        .map((b) => [b.kind, b.x, b.z, b.w, b.d, b.h, b.ry]),
      ladders: s.islandLadders('home'),
      ladderEndsFree: s.islandLadders('home').every((lad) =>
        free(lad.bottom.x, lad.bottom.z) && free(lad.top.x, lad.top.z)),
      lanterns: s.islandPropSpots('home').lanterns.length,
      crates: s.islandPropSpots('home').crates.length,
      barrels: s.islandPropSpots('home').barrels.length,
      localObstacles: s.OBSTACLES_LOCAL.length,
      rocks: s.islandRockSpots('home').length,
      trees: s.scatterTreeSpots('home').length,
      stallObstacles: s.OBSTACLES_LOCAL.filter((o) => o.r === 2.3).length,
      spotsFree: [[0, 8.5], [-11, 21], [0, 12], [-19, 39.5],
        [-27.5, 33], [-13, 37.5], [-25, 28.5]].every(([x, z]) => free(x, z)),
      formerSitesFree: [[-23, 17], [22, 12], [12, 28], [18, 37]]
        .every(([x, z]) => free(x, z)),
      npcsFree: s.npcDefs().every((n) => free(n.x, n.z)),
      route: [[-11, 21], [0, 12], [-19, 39.5], [-27.5, 33],
        [0, 43.5], [31, 5]].every(([x, z]) => route(x, z)),
      coastBand: [[-31, 5], [31, 5], [-31, 43.5], [31, 43.5],
        [0, 43.5], [-31, 24], [31, 24], [0, 5]]
        .every(([x, z]) => band(x, z)),
      shadowWater: s.SHADOW_CANDIDATES.every((c) =>
        (s.waterAt(c.x, c.z) || {}).kind === c.kind),
      migPlaza: s.validateSavedPosition(
        { island: 'home', x: 0, z: 36, rotY: 0, worldVer: 2 }),
      migMerchant: s.validateSavedPosition(
        { island: 'home', x: -33, z: 63, rotY: 0, worldVer: 2 }),
      migPier: s.validateSavedPosition(
        { island: 'home', x: 40.5, z: 4.5, rotY: 0, worldVer: 2 }),
      keepNoVer: s.validateSavedPosition(
        { island: 'home', x: 0, z: 12, rotY: 0 }),
      keepV3: s.validateSavedPosition(
        { island: 'home', x: 0, z: 12, rotY: 0, worldVer: 3 }),
      migIntoShop: s.validateSavedPosition(
        { island: 'home', x: -33, z: 85.5, rotY: 0, worldVer: 2 }),
      migIntoPond: s.validateSavedPosition(
        { island: 'home', x: -57, z: 99, rotY: 0, worldVer: 2 }),
      migOutside: s.validateSavedPosition(
        { island: 'home', x: 500, z: 500, rotY: 0, worldVer: 2 }),
    }));
  `], { cwd: root, env: { ...baseEnv, FISHING_MODE: 'lumi' } },
  (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
});
const nearEq = (a, b) => Math.abs(a - b) < 1e-9;
check('島が1/3サイズ（LAYOUT_K・歩行範囲・ため池・商人・広場・海域）',
  nearEq(layout.layoutK, 1 / 3) && layout.islandScale === 1
  && layout.worldVer === 3 && layout.maxMoveSpeed === 8.6
  && nearEq(layout.plaza.minX, -30) && nearEq(layout.plaza.maxX, 30)
  && nearEq(layout.plaza.minZ, 5) && nearEq(layout.plaza.maxZ, 42)
  && nearEq(layout.walk.minX, -33) && nearEq(layout.walk.maxX, 33)
  && nearEq(layout.walk.minZ, 3.8) && nearEq(layout.walk.maxZ, 45.2)
  && nearEq(layout.pond.x, -19) && nearEq(layout.pond.z, 33)
  && nearEq(layout.pond.rx, 7.5) && nearEq(layout.pond.rz, 5)
  && nearEq(layout.merchant.x, -11) && nearEq(layout.merchant.z, 21)
  && nearEq(layout.plazaPoint.x, 0) && nearEq(layout.plazaPoint.z, 12)
  && layout.sea.minX === -170 && layout.sea.maxX === 170
  && layout.sea.minZ === -170 && layout.sea.maxZ === 200
  && layout.fly.minX === -170 && layout.fly.maxZ === 200,
  JSON.stringify(layout));
check('建物は商人の店のみ・はしご2か所・装飾小物なし・散らし最小・跡地が歩ける',
  JSON.stringify(layout.buildings) === JSON.stringify([
    ['shop', -4, 29, 12, 8.5, 5.4, 0],
  ])
  && layout.ladders.length === 2 && layout.ladderEndsFree === true
  && layout.lanterns === 0 && layout.crates === 0 && layout.barrels === 0
  && layout.rocks === 6 && layout.trees === 8
  && layout.localObstacles === 7 && layout.stallObstacles === 0
  && layout.formerSitesFree === true,
  JSON.stringify({ buildings: layout.buildings, ladders: layout.ladders,
    lanterns: layout.lanterns, rocks: layout.rocks, trees: layout.trees }));
check('スポーン・商人・NPC・ため池岸が障害物外で魚影候補が水面にある',
  layout.spotsFree === true && layout.npcsFree === true
  && layout.shadowWater === true, JSON.stringify(layout));
check('主要動線（スポーン→商人→ため池岸→海岸）と海岸一周がBFSで通る',
  layout.route === true && layout.coastBand === true,
  JSON.stringify({ route: layout.route, coastBand: layout.coastBand }));
check('保存位置移行（worldVer2は1/3・キー無しと3は不変・障害物内は安全寄せ）',
  layout.migPlaza && layout.migPlaza.x === 0 && layout.migPlaza.z === 12
  && layout.migMerchant && layout.migMerchant.x === -11
  && layout.migMerchant.z === 21
  && layout.migPier && layout.migPier.x === 13.5 && layout.migPier.z === 1.5
  && layout.keepNoVer && layout.keepNoVer.x === 0
  && layout.keepNoVer.z === 12
  && layout.keepV3 && layout.keepV3.x === 0 && layout.keepV3.z === 12
  && layout.migIntoShop
  && !(layout.migIntoShop.x === -11 && layout.migIntoShop.z === 28.5)
  && layout.migIntoPond
  && !(layout.migIntoPond.x === -19 && layout.migIntoPond.z === 33)
  && layout.migOutside === null,
  JSON.stringify({ migPlaza: layout.migPlaza,
    migMerchant: layout.migMerchant, migPier: layout.migPier,
    keepNoVer: layout.keepNoVer, keepV3: layout.keepV3,
    migIntoShop: layout.migIntoShop, migIntoPond: layout.migIntoPond,
    migOutside: layout.migOutside }));

// ---- 認証ありルミ版サーバー ----
const PORT = 18791;
const BASE = `http://127.0.0.1:${PORT}`;
const server = startServer(PORT, {
  DISCORD_CLIENT_ID: '123456789012345678',
  DISCORD_CLIENT_SECRET: 'test-client-secret',
  TURSO_DATABASE_URL: 'https://example.invalid',
  TURSO_AUTH_TOKEN: 'test-turso-token',
  SESSION_SECRET: 'test-session-secret',
  FISHING_WALLET_STORE: 'memory',
  COIN_SYNC_SECRET: 'test-sync-secret',
});
const GUEST_PORT = 18792;
const GUEST_BASE = `http://127.0.0.1:${GUEST_PORT}`;
const guestServer = startServer(GUEST_PORT, {});

try {
  const health = await waitHealth(BASE);
  check('ルミ版health（mode/currency）',
    health && health.ok === true && health.mode === 'lumi'
    && health.currency === 'ルミ', JSON.stringify(health));

  const world = await (await fetch(BASE + '/api/world')).json();
  const home = world.islands && world.islands[0];
  check('ワールドはよりみち島1つ・深海なし・モード配信',
    world.ok === true && world.islands.length === 1
    && home.id === 'home' && world.abyss === null
    && world.mode === 'lumi' && world.currency === 'ルミ'
    && world.features.boats === false && world.features.portal === false
    && world.features.giant === false && world.features.auto === false,
    JSON.stringify({ n: world.islands && world.islands.length, mode: world.mode }));
  check('カタログは竿6本・餌5種・船なし・管理者竿なし',
    world.catalog.boats.length === 0
    && world.catalog.rods.map((r) => r.id).join(',')
      === 'wood,bamboo,carbon,yunagi,sky,coral'
    && world.catalog.rods.find((r) => r.id === 'coral').price === 2800
    && world.catalog.baits.length === 5
    && world.catalog.baits.find((b) => b.id === 'worm').price === 4
    && home.shop.boats.length === 0,
    JSON.stringify(world.catalog.rods.map((r) => [r.id, r.price])));
  check('魚は海17種＋ため池6種・ルミ価格',
    home.fish.length === 17 && home.pondFish.length === 6
    && home.fish.find((f) => f.name === 'アジ').value === 2
    && home.fish.find((f) => f.name === '伝説のクマ魚').value === 90
    && home.pondFish.find((f) => f.name === '錦鯉').value === 32,
    JSON.stringify(home.fish.map((f) => [f.name, f.value])));
  check('NPCセリフに深海・船の案内がない',
    Array.isArray(world.npcs) && world.npcs.length === 2
    && !JSON.stringify(world.npcs).includes('深海')
    && !JSON.stringify(world.npcs).includes('船'),
    JSON.stringify(world.npcs));

  const page = await (await fetch(BASE + '/')).text();
  check('配信HTMLに「コイン」表記がなくルミ表記・モード注入あり',
    !page.includes('コイン') && page.includes('ルミ')
    && page.includes("window.__FISHING_MODE__ = 'lumi'"),
    `coin=${page.includes('コイン')}`);
  // 起動時に updateChips が空の船カタログを参照して例外→
  // ログイン確認（initAccount）まで進まず「確認中…」で止まる回帰防止
  check('船なしでも目標表示が例外にならずログイン確認へ進む',
    page.includes('BOATS[0] && !save.ownedBoats.length')
    && page.includes('try { updateChips(); } catch')
    && page.includes('#新世界のボタンから入り直してね'));
  const adminPage = await (await fetch(BASE + '/admin')).text();
  check('管理画面にも「コイン」表記がない',
    !adminPage.includes('コイン') && adminPage.includes('ルミ'));

  // ---- w2 なしリンクは入室不可・案内表示 ----
  const makeLoginToken = (overrides = {}) => {
    const payload = Buffer.from(JSON.stringify({
      uid: '5553729501692698648', name: 'ルミテスト',
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: crypto.randomBytes(16).toString('hex'),
      ...overrides,
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', 'test-sync-secret')
      .update('fishing-login-link.' + payload).digest().toString('base64url');
    return `${payload}.${sig}`;
  };
  const noW2Token = makeLoginToken();
  const noW2Page = await (await fetch(
    BASE + '/auth/link?t=' + encodeURIComponent(noW2Token))).text();
  check('w2なしリンクは案内ページ（#新世界）でログイン不可',
    noW2Page.includes('#新世界') && !noW2Page.includes('🎣 釣りに入る'),
    noW2Page.slice(0, 200));
  const noW2Post = await fetch(BASE + '/auth/link', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ t: noW2Token }).toString(),
  });
  check('w2なしリンクのPOSTでもセッションが発行されない',
    noW2Post.status === 200
    && !(noW2Post.headers.get('set-cookie') || '')
      .includes('fishing_session=ey'),
    `${noW2Post.status}`);

  // OAuthログインだけのセッション（w2なし）は入室・財布とも拒否
  const signCookie = (user) => {
    const payload = Buffer.from(JSON.stringify({
      exp: Date.now() + 900000, ...user,
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', 'test-session-secret')
      .update(payload).digest().toString('base64url');
    return `fishing_session=${payload}.${sig}`;
  };
  const oauthCookie = signCookie({ id: '5553729501692698648', name: 'ルミテスト' });
  const joinNoW2 = await fetch(BASE + '/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: oauthCookie },
    body: JSON.stringify({ level: 8 }),
  });
  const joinNoW2Data = await joinNoW2.json().catch(() => ({}));
  check('w2なしセッションは入室拒否（403・案内つき）',
    joinNoW2.status === 403 && joinNoW2Data.code === 'w2_required'
    && String(joinNoW2Data.error).includes('#新世界'),
    `${joinNoW2.status} ${JSON.stringify(joinNoW2Data)}`);
  const walletNoW2 = await fetch(BASE + '/api/wallet', {
    headers: { Cookie: oauthCookie },
  });
  check('w2なしセッションは財布も拒否', walletNoW2.status === 403,
    `${walletNoW2.status}`);

  // ---- w2 ありリンクで入室 ----
  const w2Token = makeLoginToken({ w2: true });
  const w2Login = await fetch(BASE + '/auth/link', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ t: w2Token }).toString(),
  });
  const w2Cookie = (w2Login.headers.get('set-cookie') || '').split(';')[0];
  check('w2ありリンクでログインできる',
    w2Login.status === 302 && w2Cookie.includes('fishing_session=ey'),
    `${w2Login.status}`);
  const me = await (await fetch(BASE + '/api/me', {
    headers: { Cookie: w2Cookie },
  })).json();
  check('セッションにw2が保持される',
    me.user && me.user.w2 === true && me.mode === 'lumi',
    JSON.stringify(me));
  const wFetch = async (pathname, opts = {}) => {
    const res = await fetch(BASE + pathname, {
      ...opts,
      headers: {
        'Content-Type': 'application/json', Cookie: w2Cookie,
        ...(opts.headers || {}),
      },
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const join = await wFetch('/api/join', {
    method: 'POST', body: JSON.stringify({ level: 8 }),
  });
  check('w2ありセッションで入室できる（オート付与なし・巨大魚なし）',
    join.status === 200 && join.data.ok === true
    && join.data.autoGranted === false && join.data.giantEvent === null
    && join.data.island === 'home',
    JSON.stringify(join.data).slice(0, 300));
  const p = join.data;
  const act = (type, extra = {}) => wFetch('/api/action', {
    method: 'POST',
    body: JSON.stringify({ playerId: p.playerId, token: p.token, type, ...extra }),
  });

  // 無効機能のサーバー側拒否
  for (const type of ['portal', 'boat_launch', 'boat_move', 'boat_board',
    'boat_leave', 'dive', 'dive_abyss', 'surface', 'enchant',
    'hold_stone', 'give_stone']) {
    const r = await act(type, { boatId: 'woodboat', islandId: 'yunagi' });
    check(`ルミ版で ${type} が拒否される`, r.status === 403,
      `${r.status} ${JSON.stringify(r.data)}`);
  }
  const autoCast = await act('cast', { rodId: 'wood', power: 50, auto: true });
  check('ルミ版でオートキャストが拒否される', autoCast.status === 403,
    `${autoCast.status}`);

  // 残高を同期（Botがルミ残高を confirm する想定）
  const syncHeaders = { 'x-coin-sync-secret': 'test-sync-secret' };
  await fetch(BASE + '/api/coin-sync/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...syncHeaders },
    body: JSON.stringify({
      users: [{ id: '5553729501692698648', name: 'ルミテスト', balance: 5000 }],
      ackTxIds: [],
    }),
  });
  const wallet0 = await wFetch('/api/wallet');
  check('同期残高がルミ額で表示される',
    wallet0.data.balance === 5000, JSON.stringify(wallet0.data));

  // 購入: 餌20個パック4ルミ・竿2800ルミ・船は買えない
  const buyBait = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'bait', itemId: 'worm', packs: 1, txId: 'lumi:buy-bait' }),
  });
  check('餌20個パックが4ルミで買える',
    buyBait.status === 200 && buyBait.data.spent === 4
    && buyBait.data.balance === 4996,
    JSON.stringify(buyBait.data));
  const buyRod = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'rod', itemId: 'coral', txId: 'lumi:buy-rod' }),
  });
  check('珊瑚の竿が2800ルミで買える',
    buyRod.status === 200 && buyRod.data.spent === 2800,
    JSON.stringify(buyRod.data));
  const buyBoat = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'boat', itemId: 'woodboat', txId: 'lumi:buy-boat' }),
  });
  check('船は買えない', buyBoat.status === 400, `${buyBoat.status}`);
  const buyAdminRod = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'rod', itemId: 'admin', txId: 'lumi:buy-admin' }),
  });
  check('管理者限定竿は買えない', buyAdminRod.status === 400,
    `${buyAdminRod.status}`);

  // 釣って売る（桟橋北端へ移動→キャスト→フック→リール）
  let pos = { x: p.x, z: p.z };
  for (let i = 0; i < 160 && Math.hypot(pos.x, pos.z) > 0.3; i++) {
    const dx = 0 - pos.x, dz = 0 - pos.z;
    const d = Math.hypot(dx, dz);
    const step = Math.min(1.7, d);
    const side = i % 3 === 2 ? 0.9 : 0;
    const mv = await act('move', {
      x: pos.x + dx / d * step - dz / d * side,
      z: pos.z + dz / d * step + dx / d * side,
      rotY: 0, moving: true,
    });
    pos = { x: mv.data.x, z: mv.data.z };
    await sleep(80);
  }
  const cast = await act('cast', { rodId: 'wood', baitId: 'worm', power: 50 });
  check('ルミ版でキャストできる', cast.data.ok === true,
    JSON.stringify(cast.data));
  await sleep((cast.data.biteInMs || 400) + 60);
  const hook = await act('hook');
  check('フッキングできる', hook.data.hooked === true,
    JSON.stringify(hook.data));
  await sleep((hook.data.minReelMs || 1500) + 100);
  const reel = await act('reel_result', { success: true });
  check('釣果がルミ価格でバッグに入り石は出ない',
    reel.data.caught === true && reel.data.fish.bagged === true
    && reel.data.fish.price >= 1 && reel.data.fish.price <= 1100
    && reel.data.fish.enchantStone === false,
    JSON.stringify(reel.data.fish));
  const sell = await wFetch('/api/wallet/sell', {
    method: 'POST',
    body: JSON.stringify({ all: true, txId: 'lumi:sell' }),
  });
  check('売却でルミ額が増える',
    sell.status === 200 && sell.data.soldTotal === reel.data.fish.price,
    JSON.stringify(sell.data));

  // 台帳（coin-sync pending）にルミ額で積まれる
  const pending = await (await fetch(BASE + '/api/coin-sync/pending', {
    headers: syncHeaders,
  })).json();
  check('台帳に購入・売却がルミ額で積まれる',
    pending.entries.some((e) => e.kind === 'buy' && e.delta === -4
      && String(e.detail).includes('×20'))
    && pending.entries.some((e) => e.kind === 'buy' && e.delta === -2800)
    && pending.entries.some((e) => e.kind === 'sell'
      && e.delta === reel.data.fish.price),
    JSON.stringify(pending.entries));

  // クエスト・進捗がルミ規模で動く
  const quest = await wFetch('/api/quests/accept', {
    method: 'POST', body: JSON.stringify({ giver: '商人まる' }),
  });
  check('クエスト報酬がルミ規模・文言もルミ',
    quest.status === 200 && quest.data.quest.rewardCoins <= 150
    && !JSON.stringify(quest.data.quest).includes('コイン'),
    JSON.stringify(quest.data.quest));
  const progress = await wFetch('/api/progress');
  check('進捗・注文・報酬がルミ規模',
    progress.status === 200
    && progress.data.rewards.every((r) => r.coins <= 1000)
    && progress.data.orders.length === 3,
    JSON.stringify(progress.data.rewards && progress.data.rewards.slice(0, 3)));

  // 管理パネル: 巨大魚・オート・石は拒否、ルミ付与は上限内のみ
  const adminCookie = signCookie({
    id: '1113729501692698644', name: '管理者', w2: true,
  });
  const aFetch = async (pathname, opts = {}) => {
    const res = await fetch(BASE + pathname, {
      ...opts,
      headers: {
        'Content-Type': 'application/json', Cookie: adminCookie,
        ...(opts.headers || {}),
      },
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const adminJoin = await aFetch('/api/join', {
    method: 'POST', body: JSON.stringify({ level: 8 }),
  });
  check('管理者もw2で入室できる', adminJoin.status === 200,
    `${adminJoin.status}`);
  for (const [pathname, body] of [
    ['/api/admin/panel/giant-event', { action: 'start' }],
    ['/api/admin/panel/auto-grant', { playerId: p.playerId, granted: true }],
    ['/api/admin/panel/stones', { count: 1 }],
  ]) {
    const r = await aFetch(pathname, {
      method: 'POST', body: JSON.stringify(body),
    });
    check(`管理パネル ${pathname} がルミ版で拒否される`,
      r.status === 403, `${r.status} ${JSON.stringify(r.data)}`);
  }
  const adminCoinsOver = await aFetch('/api/admin/panel/coins', {
    method: 'POST', body: JSON.stringify({ delta: 100001 }),
  });
  check('管理者ルミ付与は±10万まで', adminCoinsOver.status === 400,
    `${adminCoinsOver.status} ${JSON.stringify(adminCoinsOver.data)}`);
  const adminWorldAdd = await aFetch('/api/admin/world/islands', {
    method: 'POST', body: JSON.stringify({ id: 'testisle' }),
  });
  check('ルミ版では島追加APIが拒否される', adminWorldAdd.status === 403,
    `${adminWorldAdd.status}`);

  // ---- ゲスト環境（認証未設定）は従来通り入れる ----
  const guestHealth = await waitHealth(GUEST_BASE);
  check('ゲスト用ルミ版サーバー起動',
    guestHealth && guestHealth.mode === 'lumi', JSON.stringify(guestHealth));
  const guestJoin = await fetch(GUEST_BASE + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ゲスト', level: 1 }),
  });
  const guestJoinData = await guestJoin.json().catch(() => ({}));
  check('ゲスト環境ではw2なしで入室できる',
    guestJoin.status === 200 && guestJoinData.ok === true,
    `${guestJoin.status} ${JSON.stringify(guestJoinData).slice(0, 200)}`);
  const guestWorld = await (await fetch(GUEST_BASE + '/api/world')).json();
  check('ゲスト環境でも島は1つ',
    guestWorld.islands.length === 1, `${guestWorld.islands.length}`);
} catch (err) {
  fail++;
  console.log('FAIL 例外', err && err.stack || err);
} finally {
  server.kill();
  guestServer.kill();
}
console.log(`\n結果: PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
