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
      secretMax: s.lumiFishPrice(35, 1, 30),
      commonMin: s.lumiFishPrice(1, 0, 1),
      appraiseFee: [s.appraiseFee(1), s.appraiseFee(35)],
      dexAll: s.rewardDefs(st).find((r) => r.id === 'dex:all').coins,
      dexHome: s.rewardDefs(st).find((r) => r.id === 'dex:home').coins,
      orders: s.dailyOrders().map((o) => o.value),
      table: s.tableName('fishing_wallets'),
      stoneRate: s.STONE_RATE,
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
check('魚価格期待値が想定範囲（海1.2〜1.6・池1.3〜1.8ルミ/匹）',
  econ.seaEV > 1.2 && econ.seaEV < 1.6
  && econ.pondEV > 1.3 && econ.pondEV < 1.8,
  `sea=${econ.seaEV} pond=${econ.pondEV}`);
check('コモン最低1ルミ・シークレット二重変異でも経済が壊れない',
  econ.commonMin === 1 && econ.secretMax > 35 && econ.secretMax <= 400,
  JSON.stringify(econ));
check('鑑定料・図鑑報酬がルミ規模',
  econ.appraiseFee[0] === 1 && econ.appraiseFee[1] === 2
  && econ.dexAll === 150 && econ.dexHome >= 5 && econ.dexHome <= 15,
  JSON.stringify(econ));
check('注文対象がルミ価格帯・島外保存位置はhomeへ寄る',
  econ.orders.length === 3 && econ.orders.every((v) => v <= 8)
  && econ.savedOutside && econ.savedOutside.island === 'home',
  JSON.stringify(econ));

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
    && world.catalog.rods.find((r) => r.id === 'coral').price === 1400
    && world.catalog.baits.length === 5
    && world.catalog.baits.find((b) => b.id === 'worm').price === 2
    && home.shop.boats.length === 0,
    JSON.stringify(world.catalog.rods.map((r) => [r.id, r.price])));
  check('魚は海17種＋ため池6種・ルミ価格',
    home.fish.length === 17 && home.pondFish.length === 6
    && home.fish.find((f) => f.name === 'アジ').value === 1
    && home.fish.find((f) => f.name === '伝説のクマ魚').value === 35
    && home.pondFish.find((f) => f.name === '錦鯉').value === 10,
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

  // 購入: 餌20個パック2ルミ・竿1400ルミ・船は買えない
  const buyBait = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'bait', itemId: 'worm', packs: 1, txId: 'lumi:buy-bait' }),
  });
  check('餌20個パックが2ルミで買える',
    buyBait.status === 200 && buyBait.data.spent === 2
    && buyBait.data.balance === 4998,
    JSON.stringify(buyBait.data));
  const buyRod = await wFetch('/api/wallet/buy', {
    method: 'POST',
    body: JSON.stringify({ kind: 'rod', itemId: 'coral', txId: 'lumi:buy-rod' }),
  });
  check('珊瑚の竿が1400ルミで買える',
    buyRod.status === 200 && buyRod.data.spent === 1400,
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
    && reel.data.fish.price >= 1 && reel.data.fish.price <= 400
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
    pending.entries.some((e) => e.kind === 'buy' && e.delta === -2
      && String(e.detail).includes('×20'))
    && pending.entries.some((e) => e.kind === 'buy' && e.delta === -1400)
    && pending.entries.some((e) => e.kind === 'sell'
      && e.delta === reel.data.fish.price),
    JSON.stringify(pending.entries));

  // クエスト・進捗がルミ規模で動く
  const quest = await wFetch('/api/quests/accept', {
    method: 'POST', body: JSON.stringify({ giver: '商人まる' }),
  });
  check('クエスト報酬がルミ規模・文言もルミ',
    quest.status === 200 && quest.data.quest.rewardCoins <= 60
    && !JSON.stringify(quest.data.quest).includes('コイン'),
    JSON.stringify(quest.data.quest));
  const progress = await wFetch('/api/progress');
  check('進捗・注文・報酬がルミ規模',
    progress.status === 200
    && progress.data.rewards.every((r) => r.coins <= 500)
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
