// スモークテスト: サーバーをテストポートで起動し、2人入室→自由移動(x/z/向き)→
// 範囲外・テレポートのクランプ→障害物の当たり判定→陸地キャスト拒否→
// 竿/餌/パワー付きキャスト→Shake短縮→フッキング→釣果（レアリティ/変異/重さ/XP）→
// チャット/スタンプ→船の操縦・同乗・下船→島別魚プール→health を検証
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 船を出して経由点を操縦し、目的地の船着き場近くで降りるヘルパー。
// actFn(type, extra) は対象プレイヤーのaction。目的地は島原点(ox,oz)。
async function sailRoute(actFn, destOx, destOz, via, boatId = 'jet') {
  const launch = await actFn('boat_launch', { boatId });
  if (!launch.data.ok) return { launch, leave: null, pos: null };
  let cur = { x: launch.data.x, z: launch.data.z };
  const target = { x: destOx + 40.5, z: destOz - 7.5 }; // BOAT_LOCAL（桟橋北の海上）
  const points = [...(via || []), target];
  for (const pt of points) {
    for (let i = 0; i < 160 && Math.hypot(pt.x - cur.x, pt.z - cur.z) > 0.3; i++) {
      const dx = pt.x - cur.x, dz = pt.z - cur.z;
      const d = Math.hypot(dx, dz);
      const step = Math.min(28, d); // jet速度29.7×テスト倍率20の上限内（島間が伸びた分を刻みで吸収）
      const mv = await actFn('boat_move', {
        x: cur.x + dx / d * step, z: cur.z + dz / d * step,
        rotY: Math.atan2(-dx, -dz), moving: true,
      });
      if (!mv.data.ok) return { launch, leave: null, pos: cur, moveError: mv };
      if (mv.data.dropped) { await sleep(60); i--; continue; }
      cur = { x: mv.data.x, z: mv.data.z };
      await sleep(60);
    }
  }
  await sleep(1100); // 下船レート制限（1秒）を避ける
  const leave = await actFn('boat_leave');
  return { launch, leave, pos: leave.data.ok ? { x: leave.data.x, z: leave.data.z } : cur };
}

const guestEnv = { ...process.env };
for (const key of ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET',
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'SESSION_SECRET',
  'AUTH_RELAY_URL', 'COIN_SYNC_SECRET', 'FISHING_WALLET_STORE']) delete guestEnv[key];
const server = spawn('node', ['server.js'], {
  cwd: root,
  env: {
    ...guestEnv, PORT: String(PORT),
    FISHING_BITE_MIN_MS: '2200', FISHING_BITE_MAX_MS: '2600',
    FISHING_BOAT_SPEED_MULT: '20', // 船の速度上限を上げて操縦移動を短縮
    FISHING_STONE_RATE: '1', // エンチャント石が必ず出るようにして検証
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

async function post(pathname, body) {
  const res = await fetch(BASE + pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// SSE購読ヘルパー
function subscribe(player, base = BASE) {
  const events = [];
  const waiters = [];
  const ctrl = new AbortController();
  let resolveEnded;
  const ended = new Promise((r) => { resolveEnded = r; });
  (async () => {
    try {
      const res = await fetch(
        `${base}/api/events?playerId=${player.playerId}&token=${player.token}`,
        { signal: ctrl.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const evMatch = chunk.match(/^event: (.+)$/m);
          const dataMatch = chunk.match(/^data: (.+)$/m);
          if (!evMatch || !dataMatch) continue;
          const ev = { event: evMatch[1], data: JSON.parse(dataMatch[1]) };
          events.push(ev);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(ev)) { waiters[i].resolve(ev); waiters.splice(i, 1); }
          }
        }
      }
    } catch (_) { /* abort */ }
    resolveEnded(true);
  })();
  return {
    events,
    ended,
    waitFor(pred, timeoutMs = 6000) {
      const found = events.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error('SSE waitFor timeout')), timeoutMs);
      });
    },
    close: () => ctrl.abort(),
  };
}

try {
  // 起動待ち
  let health = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.ok) { health = await res.json(); break; }
    } catch (_) {}
    await sleep(100);
  }
  check('health応答', health && health.ok === true, JSON.stringify(health));

  const page = await (await fetch(BASE + '/')).text();
  check('トップページ配信', page.includes('よりみち釣り桟橋'));
  check('図鑑UI（島タブ・進捗・検索・カードグリッド）が配信される',
    page.includes('id="booktabs"') && page.includes('id="booksummary"')
    && page.includes('id="booksearch"') && page.includes('bookgrid')
    && page.includes('data-bookfilter="found"'));
  check('管理者パネル（🛠ボタン・魚/レベル/コイン操作）が配信される',
    page.includes('id="adminbtn"') && page.includes('id="adminoverlay"')
    && page.includes('次に釣れる魚に固定') && page.includes('/api/admin/panel/grant-fish'));
  check('目標の表示切替（隠すとn/40だけ・設定保持）が配信される',
    page.includes('id="objtoggle"') && page.includes('id="objmini"')
    && page.includes('fishing-objective-hidden') && page.includes('#objective.collapsed'));
  check('短期目標1行と釣果の山場（NEW・自己ベスト）表示が配信される',
    page.includes('id="shortgoal"') && page.includes('function shortGoalText(g)')
    && page.includes('function nextPurchaseGoal()')
    && page.includes('function islandBookGoal()')
    && page.includes('#objective.collapsed #shortgoal')
    && page.includes('id="resultbadges"')
    && page.includes("addBadge('new', '✨ NEW')")
    && page.includes("addBadge('best', '🏆 自己ベスト！')")
    && page.includes('function recordBookFish(fish)')
    && page.includes('catchStreak = Number.isFinite(fish.combo)') && page.includes('catchStreak = 0'));
  {
    // 配信ページから純粋関数を切り出して目標選択・NEW/自己ベスト判定を検証
    const extractFn = (name) => {
      const m = page.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
      if (!m) throw new Error(`extract ${name}`);
      return m[0];
    };
    const shortGoalText = new Function(`return (${extractFn('shortGoalText')})`)();
    const bamboo = { icon: '🎣', name: '竹の竿', price: 300, level: 2 };
    const homeBook = { label: 'よりみち島', found: 0, total: 21 };
    const goalCases = [
      [{ coins: 0, level: 1, streak: 0, buy: bamboo, book: homeBook },
        '🎣 あと300コインで竹の竿（Lv2〜）'],
      [{ coins: 350, level: 2, streak: 0, buy: bamboo, book: homeBook },
        '🎣 竹の竿が買える！'],
      // 今の島で売っていないものは販売島を添える
      [{ coins: 900, level: 4, streak: 0,
        buy: { icon: '🎣', name: 'カーボン竿', price: 800, level: 4, away: '夕凪島' },
        book: homeBook },
        '🎣 カーボン竿が買える！（夕凪島）'],
      [{ coins: 350, level: 1, streak: 0, buy: bamboo, book: null },
        '🎣 あとLv1で竹の竿'],
      // あと少しで買える場合は図鑑あと少しより購入を優先
      [{ coins: 200, level: 2, streak: 0, buy: bamboo,
        book: { label: 'よりみち島', found: 18, total: 21 } },
        '🎣 あと100コインで竹の竿'],
      // 購入が遠く図鑑があと少しなら図鑑を出す
      [{ coins: 0, level: 5, streak: 0,
        buy: { icon: '🎣', name: '夕凪の竿', price: 1200, level: 5 },
        book: { label: 'よりみち島', found: 18, total: 21 } },
        '📖 図鑑 18/21（あと3種）'],
      // 連続5匹以上はコンボ表示（買えるものがある場合だけそちら優先）
      [{ coins: 0, level: 5, streak: 7,
        buy: { icon: '🎣', name: '夕凪の竿', price: 1200, level: 5 },
        book: { label: 'よりみち島', found: 18, total: 21 } },
        '🔥 連続7匹中！'],
      [{ coins: 99999, level: 30, streak: 0, buy: null,
        book: { label: '深海', found: 2, total: 6 } },
        '📖 深海の図鑑 2/6'],
      [{ coins: 0, level: 30, streak: 0, buy: null,
        book: { label: '深海', found: 6, total: 6 } },
        '📖 深海の図鑑コンプリート！'],
      [{ coins: 0, level: 1, streak: 0, buy: null, book: null }, ''],
    ];
    const goalResults = goalCases.map(([input]) => shortGoalText(input));
    check('短期目標の選択（次の竿・図鑑・コンボの優先順位）',
      goalCases.every(([, want], i) => goalResults[i] === want),
      JSON.stringify(goalResults));

    const bookSave = { book: {} };
    const recordBookFish = new Function('save',
      `${extractFn('recordBookFish')}; return recordBookFish;`)(bookSave);
    const firstCatch = recordBookFish({ name: 'アジ', size: 20 });
    const smallerCatch = recordBookFish({ name: 'アジ', size: 18 });
    const bestCatch = recordBookFish({ name: 'アジ', size: 25 });
    bookSave.book['サバ'] = 3; // 数値だけの旧形式
    const legacyCatch = recordBookFish({ name: 'サバ', size: 30 });
    check('図鑑初登録NEWと自己ベスト判定（初登録はNEWのみ・最大サイズ保持）',
      firstCatch.isNew === true && firstCatch.isBest === false
      && smallerCatch.isNew === false && smallerCatch.isBest === false
      && bestCatch.isNew === false && bestCatch.isBest === true
      && bestCatch.prevMax === 20
      && bookSave.book['アジ'].n === 3 && bookSave.book['アジ'].max === 25
      && legacyCatch.isNew === false && bookSave.book['サバ'].n === 4
      && bookSave.book['サバ'].max === 30,
      JSON.stringify([firstCatch, smallerCatch, bestCatch, legacyCatch, bookSave.book]));
  }
  check('ワールドマップUI（ボタン・オーバーレイ・島一覧・解放条件・現在位置）が配信される',
    page.includes('id="mapbtn"') && page.includes('id="mapoverlay"')
    && page.includes('id="worldmap"') && page.includes('id="maplist"')
    && page.includes('id="mapdetail"') && page.includes('function renderWorldMap()')
    && page.includes('function openWorldMap()')
    && page.includes("apiJson('/api/islands/unlock')")
    && page.includes('mapmarker') && page.includes('解放条件')
    && page.includes('compassisland') && page.includes('未解放')
    && page.includes('pondLabel') && page.includes('地下湖')
    && page.includes('鍾乳島Lv32〜') && page.includes('天空島Lv44〜')
    && page.includes('id="portalbtn"') && page.includes('id="portaloverlay"')
    && page.includes('function renderPortalPanel')
    && page.includes('function travelPortal')
    && page.includes('船では行けない'));
  check('解放状態の後着通知・再取得リトライ・確認中表示が配信される',
    page.includes("on('unlock_state'")
    && page.includes('unlockRetryTimer')
    && page.includes('function isIslandLockedConfirmed')
    && page.includes('解放状態を確認中だよ'));
  {
    // マップ描画コードに隠しエリアを出さない（公開の深海の渦は出してよい）
    const mapCode = page.slice(page.indexOf('function renderWorldMap()'),
      page.indexOf('function openWorldMap()'));
    check('ワールドマップに隠しエリアが出ない',
      mapCode.length > 500 && !mapCode.includes('DEEP')
      && !mapCode.includes('WHIRLPOOL') && !mapCode.includes('祭壇')
      && mapCode.includes('深海の渦'));
    const guestUnlock = await (await fetch(BASE + '/api/islands/unlock')).json();
    check('認証未設定（ゲスト）では解放状態は全島解放扱い',
      guestUnlock.ok === true && guestUnlock.bypass === true
      && guestUnlock.islands.shonyu.unlocked === true
      && guestUnlock.islands.tenku.unlocked === true,
      JSON.stringify(guestUnlock).slice(0, 300));
    // クライアントの島定義正規化で portal フラグが落ちると、ポータル島の
    // 海が水面判定にならず桟橋・海岸で釣れない／ポータル行き先が空になる
    // （2026-12-17 実機報告の回帰テスト）。配信ページから関数を抜き出して実行。
    const normStart = page.indexOf('function normalizeIslandDef(raw)');
    const normEnd = page.indexOf('\nlet threeReady', normStart);
    const normFn = normStart >= 0 && normEnd > normStart
      ? new Function('hexNum', 'FALLBACK_SHOP',
        page.slice(normStart, normEnd) + '\nreturn normalizeIslandDef;')(
        (c, fb) => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c)
          ? parseInt(c.slice(1), 16) : fb), {})
      : null;
    const normPortal = normFn && normFn({
      id: 'shonyu', name: '鍾乳島', ox: -1000, oz: 1800, portal: true,
      requiredLevel: 32, unlock: [{ type: 'level', need: 30 }],
      theme: {}, fish: [], pondFish: [], shop: { rods: [], baits: [], boats: [] },
    });
    const normNormal = normFn && normFn({
      id: 'home', name: 'よりみち島', ox: 0, oz: 0, requiredLevel: 1,
      theme: {}, fish: [], pondFish: [], shop: { rods: [], baits: [], boats: [] },
    });
    check('クライアント島定義でportalフラグが保持される（ポータル島で釣れる前提）',
      !!normPortal && normPortal.portal === true
      && Array.isArray(normPortal.unlock) && normPortal.unlock.length === 1
      && !!normNormal && normNormal.portal === false
      && page.includes('🔒 未解放だから釣れないよ'),
      JSON.stringify([normPortal && normPortal.portal,
        normNormal && normNormal.portal]));
  }
  check('閉じるボタンがパネル下部に常時固定（sticky）で配信される',
    page.includes('.panel .closebtn') && page.includes('position: sticky; bottom: 10px'));
  check('レベル不足ゲージ（差で増減が変わる式）が配信される',
    page.includes('function underLevelGain(levelDiff)')
    && page.includes('Math.max(5, 24 - diff * 4)')
    && page.includes('reel.progress += reel.underLevelGain * (reel.gainMult || 1) * dt')
    && page.includes('reel.progress -= underLevelDecay(reel.levelDiff) * dt'));
  check('管理パネルのFly・TP・エンチャント石付与が配信される',
    page.includes('id="adminflybtn"') && page.includes('id="admintpisland"')
    && page.includes('id="admintpplayer"') && page.includes('id="adminstonesbtn"')
    && page.includes('/api/admin/panel/stones')
    && page.includes('id="flyupbtn"') && page.includes('id="flydownbtn"'));
  check('オート釣り（付与制ボタン・管理パネル付与・バッグ満杯停止）が配信される',
    page.includes('id="autobtn"') && page.includes('オート釣り付与')
    && page.includes('/api/admin/panel/auto-grant')
    && page.includes('バッグが満杯') && page.includes('オート釣りを止めたよ'));
  check('バッグのカテゴリタブ（魚/竿/餌/アイテム/受け取り）が配信される',
    page.includes('id="bagtabs"') && page.includes('BAG_TABS')
    && page.includes("openBag('rods')") && page.includes("openBag('baits')")
    && page.includes("'actrow' + (actions.length > 1 ? ' multi' : '')"));
  check('アタリ「！」のレアリティ色分け（シークレット虹色）が配信される',
    page.includes('BANG_TIER_COLORS') && page.includes('av.bangTier >= 6')
    && page.includes('setHSL'));
  check('エンチャント石の手持ち・譲渡が配信される',
    page.includes('holdStone') && page.includes('giveStone')
    && page.includes('stone_gift') && page.includes('buildStoneModel'));
  check('位置補正の滑らか化（dropped無視・小ズレ無視・滑らかに寄せる）が配信される',
    page.includes('posCorrection') && page.includes('!data.dropped')
    && page.includes('boatCorrection'));
  check('島LOD（core/detail・ヒステリシス・遠景ゾーン非表示）が配信される',
    page.includes('function updateIslandLod')
    && page.includes('entry.detail.visible') && page.includes('entry.core.visible')
    && page.includes('detailShow = (LUMI_MODE ? 150 : 215) * scale')
    && page.includes('coreShow = LUMI_MODE ? 270 : QUALITY_TIERS[qualityTier].coreDist')
    && page.includes('lodZones'));
  check('自動画質（FPS監視・DPR/影/雨粒子の段階切替・手動選択）が配信される',
    page.includes('QUALITY_TIERS') && page.includes('function updateQualityMonitor')
    && page.includes('function applyQualityTier')
    && page.includes('fishing-quality') && page.includes('id="qualitytoggle"')
    && page.includes('activeRainCount') && page.includes('setDrawRange'));
  check('描画軽量化（共有キャッシュ・InstancedMesh・影の隔フレーム更新）が配信される',
    page.includes('function sharedLambert') && page.includes('function shareGeo')
    && page.includes('InstancedMesh') && page.includes('userData.shared')
    && page.includes('shadowEvery') && page.includes('window.__fishingPerf'));
  // 性能回帰: PCで重い報告への対策が外れていないか（数値は上限として検査）
  check('性能対策（霧の先の島を描かない・ピクセル数上限・影隔フレーム・インスタンスのカリング）',
    page.includes('coreDist: 400') && page.includes('maxPixels')
    && page.includes('function effectivePixelRatio')
    && page.includes('function setInstancedBounds')
    && page.includes("powerPreference: 'high-performance'")
    && !page.includes('coreShow = 520')
    && !page.includes('shadowEvery: 1')
    && (page.match(/frustumCulled = false/g) || []).length <= 2);
  // オート抽選の統計検証（サーバーのdrawFishを直接呼ぶ）
  {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const srvMut = req(path.join(root, 'server.js'));
    const { drawFish, VARIANTS, normalizeAngle, clampToWalkArea } = srvMut;
    // 変異21種＋なし。倍率昇順で宇宙が最上位、出現重みは単調減少
    // （幽霊／溶岩／虹色の逆転なし）。1つ目期待倍率約1.370、
    // 二重変異込み実効約1.420（旧約1.395比+1.7%）
    const variantNames = VARIANTS.map((v) => v[0]);
    const variantTotalW = VARIANTS.reduce((sum, v) => sum + v[2], 0);
    const variantEv = VARIANTS.reduce((sum, v) => sum + v[1] * v[2], 0)
      / variantTotalW;
    const variantEvDouble = (() => {
      let ev = 0;
      for (const v of VARIANTS) {
        const p = v[2] / variantTotalW;
        if (v[0] === 'なし') { ev += p; continue; }
        ev += p * (1 - srvMut.MUTATION_SECOND_RATE) * v[1];
        const denom = VARIANTS
          .filter((x) => x[0] !== 'なし' && x[0] !== v[0])
          .reduce((a, x) => a + x[2], 0);
        for (const w of VARIANTS) {
          if (w[0] === 'なし' || w[0] === v[0]) continue;
          ev += p * srvMut.MUTATION_SECOND_RATE * (w[2] / denom)
            * Math.min(srvMut.MUTATION_TOTAL_CAP, v[1] * w[1]);
        }
      }
      return ev;
    })();
    check('変異は新5種含む22段階・倍率昇順・重み単調減少・期待倍率ほぼ据え置き',
      VARIANTS.length === 22
      && ['紅葉', '月光', '極光', '竜鱗', '宇宙'].every(
        (n) => variantNames.includes(n))
      && variantNames[VARIANTS.length - 1] === '宇宙'
      && VARIANTS[VARIANTS.length - 1][1] === 15
      && VARIANTS.find((v) => v[0] === '極光')[1] === 12
      && VARIANTS.every((v, i) => i === 0 || v[1] > VARIANTS[i - 1][1])
      && VARIANTS.every((v, i) => i <= 1 || v[2] < VARIANTS[i - 1][2])
      && Math.abs(variantTotalW - 100) < 1e-9
      && Math.abs(variantEv - 1.370) < 0.005
      && Math.abs(variantEvDouble - 1.420) < 0.005,
      `ev=${variantEv.toFixed(4)} evDouble=${variantEvDouble.toFixed(4)} names=${variantNames.join('/')}`);
    check('normalizeAngleは巨大値・NaN・Infinityでも止まらず範囲内を返す',
      [1e308, -1e308, 1e15, Math.PI * 3, -Math.PI * 3].every(
        (a) => Number.isFinite(normalizeAngle(a))
          && Math.abs(normalizeAngle(a)) <= Math.PI)
      && normalizeAngle(NaN) === 0 && normalizeAngle(Infinity) === 0
      && normalizeAngle(-Infinity) === 0
      && Math.abs(normalizeAngle(Math.PI / 2) - Math.PI / 2) < 1e-12);
    const clampedHuge = clampToWalkArea(1e308, -1e308);
    check('clampToWalkAreaは極端な座標でも有限な歩行範囲内を返す',
      Number.isFinite(clampedHuge.x) && Number.isFinite(clampedHuge.z)
      && srvMut.inWalkArea(clampedHuge.x, clampedHuge.z),
      JSON.stringify(clampedHuge));
    // ---- ワールド拡大（島約3倍・島間展開）の回帰テスト ----
    {
      const landRectsOf = (isl) => [
        { minX: isl.ox - 51.6, maxX: isl.ox + 51.6, minZ: isl.oz - 4.2, maxZ: isl.oz + 16.2 },
        { minX: isl.ox - 100.5, maxX: isl.ox + 100.5, minZ: isl.oz + 10.5, maxZ: isl.oz + 136.5 },
      ];
      const homePier = srvMut.WALK_RECTS.find((r) => r.island === 'home' && r.pier);
      const homeLand = srvMut.WALK_RECTS.find((r) => r.island === 'home' && !r.pier);
      check('島フットプリントが従来比約3倍（歩行範囲の幅・奥行）',
        srvMut.ISLAND_SCALE === 3 && srvMut.WORLD_VER === 2
        && Math.abs((homeLand.maxX - homeLand.minX) / 66 - 3) < 0.01
        && Math.abs((homeLand.maxZ - homeLand.minZ) / 41.4 - 3) < 0.01
        && Math.abs((homePier.maxX - homePier.minX) / 31 - 3) < 0.01
        && Math.abs((homePier.maxZ - homePier.minZ) / 5.2 - 3) < 0.01,
        JSON.stringify({ homePier, homeLand }));
      const overlapPairs = [];
      for (let i = 0; i < srvMut.ISLANDS.length; i++) {
        for (let j = i + 1; j < srvMut.ISLANDS.length; j++) {
          for (const ra of landRectsOf(srvMut.ISLANDS[i])) {
            for (const rb of landRectsOf(srvMut.ISLANDS[j])) {
              if (ra.minX < rb.maxX && rb.minX < ra.maxX
                  && ra.minZ < rb.maxZ && rb.minZ < ra.maxZ) {
                overlapPairs.push(srvMut.ISLANDS[i].id + '/' + srvMut.ISLANDS[j].id);
              }
            }
          }
        }
      }
      check('全16島（ポータル島含む）の陸地矩形が重ならない',
        srvMut.ISLANDS.length === 16 && overlapPairs.length === 0,
        overlapPairs.join(','));
      const portalIslands = srvMut.ISLANDS.filter((i) => i.portal);
      check('ポータル島へは船で到達できない（通常海域の外）',
        portalIslands.length === 6 && portalIslands.every((i) => {
          const bx = i.ox + srvMut.BOAT_LOCAL.x, bz = i.oz + srvMut.BOAT_LOCAL.z;
          const approach = srvMut.resolveBoatMove(
            { x: Math.max(srvMut.SEA_BOUNDS.minX, Math.min(srvMut.SEA_BOUNDS.maxX, bx)),
              z: srvMut.SEA_BOUNDS.maxZ - 10 },
            { x: bx, z: bz });
          return bz > srvMut.SEA_BOUNDS.maxZ && !srvMut.isSea(bx, bz)
            && approach.z <= srvMut.SEA_BOUNDS.maxZ && approach.blocked === true;
        }),
        JSON.stringify(portalIslands.map((i) => [i.id, i.ox, i.oz])));
      const migHome = srvMut.validateSavedPosition(
        { island: 'home', x: 0, z: 12, rotY: 0, worldVer: 1 });
      const migPortal = srvMut.validateSavedPosition(
        { island: 'shonyu', x: -384, z: 734, rotY: 0, worldVer: 1 });
      const migAbyss = srvMut.validateSavedPosition(
        { island: '__abyss', x: 220, z: 410, rotY: 0, worldVer: 1 });
      const migDeep = srvMut.validateSavedPosition(
        { island: '__deep', x: 0, z: 410, rotY: 0, worldVer: 1 });
      const keepNew = srvMut.validateSavedPosition(
        { island: 'home', x: 0, z: 36, rotY: 0, worldVer: 2 });
      const keepPortal = srvMut.validateSavedPosition(
        { island: 'shonyu', x: -952, z: 1842, rotY: 0, worldVer: 2 });
      const migNoVer = srvMut.validateSavedPosition(
        { island: 'yunagi', x: 143.5, z: 1.5, rotY: 0 });
      check('保存位置移行（旧版は新配置へ・新版は再拡大なし・版なし旧座標も移行）',
        migHome && migHome.x === 0 && migHome.z === 36
        && migPortal && migPortal.x === -952 && migPortal.z === 1842
        && migAbyss && migAbyss.x === 550 && migAbyss.z === 2410
        && migDeep && migDeep.x === 0 && migDeep.z === 2410
        && keepNew && keepNew.x === 0 && keepNew.z === 36
        && keepPortal && keepPortal.x === -952 && keepPortal.z === 1842
        && migNoVer && migNoVer.x === 365.5 && migNoVer.z === 4.5,
        JSON.stringify({ migHome, migPortal, migAbyss, migDeep, keepNew, keepPortal, migNoVer }));
      check('商人・ため池・ポータル・NPC位置が全島の歩行範囲内にある',
        srvMut.ISLANDS.every((i) => srvMut.inWalkArea(i.ox - 33, i.oz + 63)
          && srvMut.inWalkArea(i.ox + srvMut.POND_LOCAL.x, i.oz + srvMut.POND_LOCAL.z)
          && srvMut.inWalkArea(i.ox + srvMut.PORTAL_LOCAL.x, i.oz + srvMut.PORTAL_LOCAL.z))
        && srvMut.npcDefs().every((n) => srvMut.inWalkArea(n.x, n.z)));
      const vortexLandDist = Math.min(...srvMut.ISLANDS.flatMap(landRectsOf).map((r) => {
        const dx = Math.max(r.minX - srvMut.ABYSS_VORTEX.x, 0, srvMut.ABYSS_VORTEX.x - r.maxX);
        const dz = Math.max(r.minZ - srvMut.ABYSS_VORTEX.z, 0, srvMut.ABYSS_VORTEX.z - r.maxZ);
        return Math.hypot(dx, dz);
      }));
      check('深海の渦が海上にあり島と重ならない',
        srvMut.isSea(srvMut.ABYSS_VORTEX.x, srvMut.ABYSS_VORTEX.z) === true
        && vortexLandDist > srvMut.ABYSS_VORTEX.r,
        JSON.stringify({ vortex: srvMut.ABYSS_VORTEX, vortexLandDist }));
      const oldBoatSpeeds = {
        woodboat: 5.6, motor: 10.5, coralcat: 13.5, jet: 16.5, staryacht: 18,
        lavajet: 21, iceboat: 23, raiboat: 26, ryuboat: 30, caveboat: 32,
        tenkuboat: 34.5, adminboat: 36,
      };
      check('船速度が従来比1.5〜2倍の範囲に収まる',
        Object.entries(oldBoatSpeeds).every(([id, oldSpeed]) => {
          const ratio = srvMut.BOATS[id].speed / oldSpeed;
          return ratio >= 1.5 && ratio <= 2.0;
        }),
        JSON.stringify(Object.fromEntries(Object.entries(srvMut.BOATS)
          .map(([id, b]) => [id, b.speed]))));
      check('魚影候補が全島で水面（sea/pond）にある',
        srvMut.ISLANDS.every((i) => srvMut.SHADOW_CANDIDATES.every((c) =>
          srvMut.waterAt(i.ox + c.x, i.oz + c.z)?.kind === c.kind)));
    }
    // ---- 島ごとの地形フィーチャー（崖・丘・クレーター等）の回帰テスト ----
    {
      const fsMod = await import('node:fs');
      const serverSrc = fsMod.readFileSync(path.join(root, 'server.js'), 'utf8');
      const adminSrc = fsMod.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
      const tableOf = (src, name) => {
        const m = src.match(new RegExp(`const ${name} = \\{[\\s\\S]*?\\n\\};`));
        return m ? m[0] : '';
      };
      check('地形フィーチャー定義がサーバー・クライアント・管理画面で一致',
        tableOf(serverSrc, 'ISLAND_TERRAIN_FEATURES') !== ''
        && tableOf(serverSrc, 'ISLAND_TERRAIN_FEATURES')
          === tableOf(page, 'ISLAND_TERRAIN_FEATURES')
        && tableOf(serverSrc, 'ISLAND_TERRAIN_FEATURES')
          === tableOf(adminSrc, 'ISLAND_TERRAIN_FEATURES')
        && tableOf(serverSrc, 'ISLAND_FEATURE_PROPS')
          === tableOf(page, 'ISLAND_FEATURE_PROPS')
        && page.includes('scatterTreeSpots') && page.includes('ISLAND_FEATURE_PROPS'));
      const signatures = new Set(srvMut.ISLANDS.map(
        (i) => JSON.stringify(srvMut.ISLAND_TERRAIN_FEATURES[i.id])));
      check('全16島に地形フィーチャーがあり島ごとに形が違う',
        srvMut.ISLANDS.every((i) => (srvMut.ISLAND_TERRAIN_FEATURES[i.id] || []).length >= 4
          && (srvMut.ISLAND_FEATURE_PROPS[i.id] || []).length >= 5
          && srvMut.scatterTreeSpots(i.id).length >= 15)
        && signatures.size === 16,
        `signatures=${signatures.size}`);
      // 崖（登れない急斜面）が各島にあり、台地の上へは斜面から登れる
      const cliffIslands = srvMut.ISLANDS.filter((isl) => {
        for (let x = -84; x <= 84; x += 3) {
          for (let z = 21; z <= 120; z += 3) {
            const g = srvMut.terrainGradientAt(isl.ox + x, isl.oz + z);
            if (Math.hypot(g.x, g.z) > srvMut.MAX_SLOPE + 0.15) return true;
          }
        }
        return false;
      });
      check('全島に登れない崖面（急斜面）がある', cliffIslands.length === 16,
        cliffIslands.map((i) => i.id).join(','));
      // 主要動線と海岸一周: 島ごとに船着き場からBFS（2units格子・登り勾配制限）
      const bfsReached = (isl) => {
        const localObs = srvMut.OBSTACLES.filter(
          (o) => Math.abs(o.x - isl.ox) <= 105 && Math.abs(o.z - isl.oz) <= 145);
        const blocked = (x, z) => localObs.some(
          (o) => Math.hypot(isl.ox + x - o.x, isl.oz + z - o.z) < o.r + 0.38)
          || srvMut.inPond(isl.ox + x, isl.oz + z);
        const hAt = (x, z) => srvMut.terrainHeightLocal(x, z, isl.id);
        const seen = new Set(['40,14']);
        const q = [[40, 14]];
        while (q.length) {
          const [x, z] = q.shift();
          for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2],
            [2, 2], [2, -2], [-2, 2], [-2, -2]]) {
            const nx = x + dx, nz = z + dz;
            if (nx < -98 || nx > 98 || nz < 12 || nz > 135) continue;
            if (seen.has(`${nx},${nz}`) || blocked(nx, nz)) continue;
            if (hAt(nx, nz) - hAt(x, z) > 0.5 * Math.hypot(dx, dz) + 0.01) continue;
            seen.add(`${nx},${nz}`);
            q.push([nx, nz]);
          }
        }
        const near = (tx, tz) => [...seen].some((k) => {
          const [x, z] = k.split(',').map(Number);
          return Math.hypot(x - tx, z - tz) <= 3.5;
        });
        return near;
      };
      const routeFails = [];
      for (const isl of srvMut.ISLANDS) {
        const near = bfsReached(isl);
        const targets = {
          merchant: [-33, 58], pondShore: [-32, 99], portal: [42, 42],
          coastNW: [-94, 16], coastNE: [94, 16], coastSW: [-94, 130],
          coastSE: [94, 130], coastS: [0, 130],
        };
        for (const [name, [tx, tz]] of Object.entries(targets)) {
          if (!near(tx, tz)) routeFails.push(`${isl.id}:${name}`);
        }
        for (const f of srvMut.ISLAND_TERRAIN_FEATURES[isl.id]) {
          if (f[0] === 'mesa' && !near(f[1], f[2])) {
            routeFails.push(`${isl.id}:mesaTop`);
          }
        }
      }
      check('主要動線（船着き場→商人・ため池・ポータル）と海岸一周・台地登頂が全島で可能',
        routeFails.length === 0, routeFails.join(','));
      // 障害物・崖面の中に保存された位置は安全な場所へ押し出される
      const inProp = srvMut.validateSavedPosition(
        { island: 'home', x: 74, z: 70, rotY: 0, worldVer: 2 });
      const treeSpot = srvMut.scatterTreeSpots('home')[0];
      const inTree = srvMut.validateSavedPosition(
        { island: 'home', x: treeSpot[0], z: treeSpot[1], rotY: 0, worldVer: 2 });
      check('新しい障害物の中の保存位置が外へ押し出される',
        inProp && !srvMut.insideObstacle(inProp.x, inProp.z)
        && inTree && !srvMut.insideObstacle(inTree.x, inTree.z),
        JSON.stringify({ inProp, inTree }));
      check('ため池・商人・ポータルまわりの地形は平らなまま',
        srvMut.ISLANDS.every((i) => Math.abs(
          srvMut.islandFeatureHeight(i.id, srvMut.POND_LOCAL.x, srvMut.POND_LOCAL.z)) < 1e-9
          && Math.abs(srvMut.islandFeatureHeight(i.id, -33, 63)) < 0.35
          && Math.abs(srvMut.islandFeatureHeight(i.id, 48, 42)) < 0.35));
      // 順路の各区間（有向）と海岸帯の中だけの一周
      {
        const STEP = 1.5;
        const segFails = [];
        for (const isl of srvMut.ISLANDS) {
          const obs = srvMut.OBSTACLES.filter((o) => Math.abs(o.x - isl.ox) <= 105
            && o.z - isl.oz >= -6 && o.z - isl.oz <= 142);
          const cell = new Map();
          for (let lz = 0; lz <= 135; lz += STEP) {
            for (let lx = -99; lx <= 99; lx += STEP) {
              const x = isl.ox + lx, z = isl.oz + lz;
              if (!srvMut.inWalkArea(x, z) || srvMut.inPond(x, z)) continue;
              if (obs.some((o) => Math.hypot(x - o.x, z - o.z) < o.r + 0.38 - 1e-6)) continue;
              cell.set(`${lx},${lz}`, srvMut.terrainHeightLocal(lx, lz, isl.id));
            }
          }
          const bfsFrom = (from, band = null) => {
            const seen = new Set([from.join(',')]);
            const q = [from];
            let head = 0;
            while (head < q.length) {
              const [lx, lz] = q[head++];
              const h = cell.get(`${lx},${lz}`);
              for (const [dx, dz] of [[STEP, 0], [-STEP, 0], [0, STEP], [0, -STEP]]) {
                const n = [lx + dx, lz + dz];
                const k = n.join(',');
                if (!cell.has(k) || seen.has(k) || (band && !band(n[0], n[1]))) continue;
                if (cell.get(k) - h > srvMut.MAX_SLOPE * STEP + 0.01) continue;
                seen.add(k);
                q.push(n);
              }
            }
            return seen;
          };
          const route = [[40.5, 4.5], [-33, 63], [-57, 114], [48, 42]];
          for (let i = 0; i < 3; i++) {
            if (!bfsFrom(route[i]).has(route[i + 1].join(','))) {
              segFails.push(`${isl.id}:route${i}`);
            }
          }
          if (srvMut.findCastTarget(isl.ox - 57, isl.oz + 114, 0, 60)?.kind !== 'pond') {
            segFails.push(`${isl.id}:pondCast`);
          }
          const coast = [[97.5, 13.5], [97.5, 133.5], [-97.5, 133.5],
            [-97.5, 13.5], [40.5, 4.5]];
          const coastBand = (lx, lz) => Math.abs(lx) >= 87 || lz <= 21 || lz >= 124.5;
          for (let i = 0; i < 5; i++) {
            if (!bfsFrom(coast[i], coastBand).has(coast[(i + 1) % 5].join(','))) {
              segFails.push(`${isl.id}:coast${i}`);
            }
          }
        }
        check('順路（船着き場→商人→ため池岸→ポータル）と海岸帯一周が全島で可能',
          segFails.length === 0, segFails.join(','));
      }
      // クライアントの歩行・地形ロジックを切り出して挙動がサーバーと一致するか
      {
        const cliStart = page.indexOf('const ISLAND_SCALE = LUMI_MODE ? 1 : 3;');
        const cliEnd = page.indexOf('// 船が浮いていられる海上か', cliStart);
        const cliCode = page.slice(cliStart, cliEnd)
          .replace(/applyWorld\(\{ version: 0, islands: FALLBACK_WORLD \}, \{ silent: true \}\);/,
            'rebuildWalkData();');
        const cli = new Function('LUMI_MODE', 'ISLANDS', 'DEEP_ISLAND', 'ABYSS_ISLAND', 'ABYSS_PLATFORM',
          'DEEP_ALTAR', 'inDeepZone', 'inAbyssZone', 'islandById',
          `${cliCode}\nreturn { terrainHeightLocal, resolveWalkMove, insideObstacle,
            scatterTreeSpots, PLAYER_RADIUS, MAX_SLOPE,
            get obstacles() { return OBSTACLES; } };`)(
          false, srvMut.ISLANDS, srvMut.DEEP_ISLAND, srvMut.ABYSS_ISLAND,
          { minX: 534, maxX: 566, minZ: 2394, maxZ: 2418 }, srvMut.DEEP_ALTAR,
          (x, z) => x >= -34 && x <= 34 && z >= 2376 && z <= 2424,
          (x, z) => x >= 516 && x <= 584 && z >= 2376 && z <= 2424,
          (id) => srvMut.islandById(id) || srvMut.ISLANDS[0]);
        let maxHeightDiff = 0;
        for (const isl of srvMut.ISLANDS) {
          for (let lz = 15; lz <= 126; lz += 4.5) {
            for (let lx = -90; lx <= 90; lx += 4.5) {
              maxHeightDiff = Math.max(maxHeightDiff, Math.abs(
                cli.terrainHeightLocal(lx, lz, isl.id)
                - srvMut.terrainHeightLocal(lx, lz, isl.id)));
            }
          }
        }
        const sortObs = (list) => list.map((o) => `${o.x},${o.z},${o.r}`).sort().join('|');
        let walkDiff = 0;
        for (const isl of srvMut.ISLANDS) {
          let probed = 0;
          for (let lz = 18; lz <= 126 && probed < 40; lz += 6) {
            for (let lx = -90; lx <= 90 && probed < 40; lx += 6) {
              const x = isl.ox + lx, z = isl.oz + lz;
              const g = srvMut.terrainGradientAt(x, z);
              if (Math.hypot(g.x, g.z) <= 0.4 && !srvMut.insideObstacle(x, z)) continue;
              probed++;
              for (const [dx, dz] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]]) {
                const a = srvMut.resolveWalkMove({ x, z }, { x: x + dx, z: z + dz });
                const b = cli.resolveWalkMove({ x, z }, { x: x + dx, z: z + dz });
                walkDiff = Math.max(walkDiff, Math.hypot(a.x - b.x, a.z - b.z));
              }
            }
          }
        }
        check('崖・障害物の当たり判定がサーバー・クライアントで一致',
          maxHeightDiff < 1e-9 && walkDiff < 1e-9
          && sortObs(cli.obstacles) === sortObs(srvMut.OBSTACLES)
          && cli.PLAYER_RADIUS === 0.38 && cli.MAX_SLOPE === srvMut.MAX_SLOPE
          && srvMut.ISLANDS.every((i) => JSON.stringify(cli.scatterTreeSpots(i.id))
            === JSON.stringify(srvMut.scatterTreeSpots(i.id))),
          `heightDiff=${maxHeightDiff} walkDiff=${walkDiff}`);
      }
      // 全島・全障害物の中の保存位置が安全な場所へ押し出される
      {
        const savedBad = [];
        for (const isl of srvMut.ISLANDS) {
          const obs = srvMut.OBSTACLES.filter((o) => Math.abs(o.x - isl.ox) <= 99
            && o.z - isl.oz >= -0.6 && o.z - isl.oz <= 135.6);
          for (const o of obs) {
            const v = srvMut.validateSavedPosition(
              { island: isl.id, x: o.x, z: o.z, rotY: 0, worldVer: 2 });
            if (!v || v.island !== isl.id || srvMut.insideObstacle(v.x, v.z)
                || srvMut.inPond(v.x, v.z) || !srvMut.inWalkArea(v.x, v.z)) {
              savedBad.push(`${isl.id}@${(o.x - isl.ox).toFixed(1)},${(o.z - isl.oz).toFixed(1)}`);
            }
          }
        }
        check('全島・全障害物の中の保存位置が安全な場所へ押し出される',
          savedBad.length === 0, savedBad.join(','));
      }
      // 実高さの分布も島ごとに違う
      {
        const heightPrints = new Set(srvMut.ISLANDS.map((isl) => {
          let s = '';
          for (let lz = 15; lz <= 126; lz += 6) {
            for (let lx = -90; lx <= 90; lx += 6) {
              s += `${srvMut.terrainHeightLocal(lx, lz, isl.id).toFixed(3)},`;
            }
          }
          return s;
        }));
        check('全16島の地形の高さ分布が島ごとに違う', heightPrints.size === 16);
      }
      // ---- 村の景観（テラス・建物・はしご・大木・小物）の回帰テスト ----
      {
        const villageTable = (src, name) => {
          const m = src.match(new RegExp(`const ${name} = \\{[\\s\\S]*?\\n\\};`));
          return m ? m[0] : '';
        };
        check('村の様式定義がサーバー・クライアントで一致し建物描画が配信される',
          villageTable(serverSrc, 'ISLAND_VILLAGE_STYLE') !== ''
          && villageTable(serverSrc, 'ISLAND_VILLAGE_STYLE')
            === villageTable(page, 'ISLAND_VILLAGE_STYLE')
          && page.includes('buildVillage') && page.includes('gableRoofGeo')
          && page.includes('ladderbtn') && page.includes('nearLadder'));
        check('全16島に建物8棟・はしご2か所・大木と岩と小物がある',
          srvMut.ISLANDS.every((i) => srvMut.islandBuildings(i.id).length === 8
            && srvMut.islandLadders(i.id).length === 2
            && srvMut.scatterTreeSpots(i.id).length >= 30
            && srvMut.islandRockSpots(i.id).length >= 24
            && srvMut.islandPropSpots(i.id).lanterns.length >= 12),
          JSON.stringify(srvMut.ISLANDS.map((i) => [i.id,
            srvMut.islandBuildings(i.id).length, srvMut.islandLadders(i.id).length,
            srvMut.scatterTreeSpots(i.id).length, srvMut.islandRockSpots(i.id).length])));
        check('建物の中は歩けず、商人の前とポータル前は開いている',
          srvMut.ISLANDS.every((i) => srvMut.islandBuildings(i.id).every(
            (b) => srvMut.insideObstacle(i.ox + b.x, i.oz + b.z))
            && !srvMut.insideObstacle(i.ox - 33, i.oz + 60)
            && !srvMut.insideObstacle(i.ox + 42, i.oz + 42)));
        check('はしごの両端が歩行範囲内で高低差がある',
          srvMut.ISLANDS.every((i) => srvMut.islandLadders(i.id).every((lad) => {
            const bh = srvMut.terrainHeightLocal(lad.bottom.x, lad.bottom.z, i.id);
            const th = srvMut.terrainHeightLocal(lad.top.x, lad.top.z, i.id);
            return srvMut.inWalkArea(i.ox + lad.bottom.x, i.oz + lad.bottom.z)
              && srvMut.inWalkArea(i.ox + lad.top.x, i.oz + lad.top.z)
              && Math.abs(th - bh) > 0.8;
          })));
        const inBuilding = srvMut.validateSavedPosition(
          { island: 'home', x: -33, z: 77, rotY: 0, worldVer: 2 });
        check('建物の中の保存位置が安全な場所へ押し出される',
          !!inBuilding && !srvMut.insideObstacle(inBuilding.x, inBuilding.z),
          JSON.stringify(inBuilding));
        // 初期スポーン範囲（広場 x±30 / z21..33）は村の建物と重なるため、
        // どの候補からでも安全な場所へ寄せられること（建物内閉じ込め防止）
        let spawnBad = 0;
        for (let sx = -30; sx <= 30; sx += 2) {
          for (let sz = 21; sz <= 33; sz += 2) {
            const safe = srvMut.findSafeSpotNear(sx, sz);
            if (!safe || srvMut.insideObstacle(safe.x, safe.z)) spawnBad++;
          }
        }
        check('初期スポーン候補が建物の中でも安全な場所へ寄せられる',
          spawnBad === 0, `bad=${spawnBad}`);
        // テラス化: 高さが段状に分布し、平らな段と急な段差が両方ある
        let flatSamples = 0, steepSamples = 0;
        for (const isl of srvMut.ISLANDS) {
          for (let x = -84; x <= 84; x += 4) {
            for (let z = 21; z <= 120; z += 4) {
              const g = srvMut.terrainGradientAt(isl.ox + x, isl.oz + z);
              const mag = Math.hypot(g.x, g.z);
              if (mag < 0.08) flatSamples++;
              if (mag > 0.65) steepSamples++;
            }
          }
        }
        check('テラス地形（平らな段と急な段差が全島に分布）',
          flatSamples > 2000 && steepSamples > 200,
          `flat=${flatSamples} steep=${steepSamples}`);
      }
      // 長いCPU検証の間にkeep-alive接続が切れていることがあるため張り直す
      for (let i = 0; i < 5; i++) {
        try { await fetch(BASE + '/api/health'); break; }
        catch (_) { await sleep(200); }
      }
    }
    // 通常抽選で新変異が出ること（統計）
    const seenVariants = new Set();
    for (let i = 0; i < 20000; i++) seenVariants.add(drawFish(0, 'home', 'sea', {}).variant);
    check('通常抽選で感電・紅葉など新変異が出る',
      seenVariants.has('感電') && seenVariants.has('泡')
      && seenVariants.has('紅葉') && seenVariants.size >= 13,
      [...seenVariants].join('/'));
    const tiers = { 'コモン': 0, 'アンコモン': 1, 'レア': 2, 'エピック': 3,
      'レジェンダリー': 4, 'ミシック': 5, 'シークレット': 6 };
    let rarePlus = 0;
    let goldRainbow = 0;
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const f = drawFish(200, 'home', 'sea', { auto: true, mutationMult: 12 });
      if ((tiers[f.rarity] ?? 0) >= 2) rarePlus++;
      if ((f.variantMult || 1) > 3) goldRainbow++;
    }
    check('オート抽選ではレア以上がほぼ出ない（1%通常抽選のみ）',
      rarePlus / N < 0.01, `rarePlus=${rarePlus}/${N}`);
    check('オート抽選では3倍超の変異がほぼ出ない',
      goldRainbow / N < 0.005, `goldRainbow=${goldRainbow}/${N}`);
    let normalRare = 0;
    for (let i = 0; i < N; i++) {
      const f = drawFish(0, 'home', 'sea', {});
      if ((tiers[f.rarity] ?? 0) >= 2) normalRare++;
    }
    check('通常抽選ではレア以上が普通に出る（オート制限が通常に波及しない）',
      normalRare / N > 0.05, `normalRare=${normalRare}/${N}`);
    // ---- 二重変異・新変異・鑑定対象・石確率の回帰テスト ----
    {
      let doubleCount = 0;
      let sameKind = 0;
      let overCap = 0;
      let badShape = 0;
      const DN = 40000;
      for (let i = 0; i < DN; i++) {
        const f = drawFish(0, 'home', 'sea', {});
        if (!Array.isArray(f.mutations) || f.mutations.length > 2) badShape++;
        if (f.mutations.length === 2) {
          doubleCount++;
          if (f.mutations[0].name === f.mutations[1].name) sameKind++;
        }
        if (f.mutationMult > srvMut.MUTATION_TOTAL_CAP) overCap++;
        const expectMult = f.mutations.length
          ? Math.min(30, f.mutations.reduce((a, m) => a * m.mult, 1)) : 1;
        if (Math.abs(f.mutationMult - expectMult) > 1e-9) badShape++;
        if (f.mutation !== (f.mutations.length ? f.mutations[0].name : 'なし')) badShape++;
      }
      check('二重変異は変異魚の約5%・同種重複なし・合計30倍上限',
        doubleCount / DN > 0.008 && doubleCount / DN < 0.017
        && sameKind === 0 && overCap === 0 && badShape === 0
        && srvMut.MUTATION_SECOND_RATE === 0.05
        && srvMut.MUTATION_TOTAL_CAP === 30,
        `double=${doubleCount}/${DN} same=${sameKind} over=${overCap} bad=${badShape}`);
      // オート制限抽選の候補は1つ目・合計とも3倍以下（2つ目含む）
      const autoFirst = srvMut.mutationCandidates(true, null);
      const autoSecondOk = autoFirst
        .filter((v) => v[0] !== 'なし')
        .every((first) => srvMut.mutationCandidates(true, first)
          .every((second) => first[1] * second[1] <= 3 + 1e-9
            && second[0] !== first[0] && second[0] !== 'なし'));
      const ryoSecond = srvMut.mutationCandidates(
        true, VARIANTS.find((v) => v[0] === '良型')).map((v) => v[0]);
      check('オート制限では合計3倍を超える二重変異候補が出ない',
        autoFirst.every((v) => v[1] <= 3) && autoSecondOk
        && ryoSecond.join() === '泡'
        && srvMut.mutationCandidates(
          true, VARIANTS.find((v) => v[0] === '発光')).length === 0,
        `ryoSecond=${ryoSecond.join('/')}`);
      // makeFish: 合計上限と旧形式互換
      const ajiDef = srvMut.FISH.find((f) => f.name === 'アジ');
      const capFish = srvMut.makeFish(ajiDef, ['宇宙', '極光'], 30);
      const legacyFish = srvMut.makeFish(
        ajiDef, VARIANTS.find((v) => v[0] === '虹色'), 30);
      const oldRecordEntries = srvMut.fishMutationEntries(
        { mutation: '黄金', mutationMult: 5 });
      check('合計倍率は30倍で頭打ち・旧単一変異記録も読める',
        capFish.mutationMult === 30 && capFish.mutations.length === 2
        && capFish.price === 960
        && legacyFish.mutation === '虹色' && legacyFish.mutation2 === null
        && legacyFish.mutations.length === 1 && legacyFish.price === 320
        && oldRecordEntries.length === 1
        && oldRecordEntries[0][0] === '黄金',
        JSON.stringify([capFish.price, legacyFish.price]));
      // 鑑定対象: 低い方優先・同種衝突時は高い方・上限は対象外
      const targetOf = (names) => {
        const entries = srvMut.normalizeMutations(names);
        const pos = srvMut.appraiseTargetPos(entries);
        return pos < 0 ? null : entries[pos][0];
      };
      check('鑑定対象は低い方（同種衝突時は高い方）・上限到達は対象外',
        targetOf(['発光', '良型']) === '良型'
        && targetOf(['泡', '良型']) === '泡'
        && targetOf(['虹色']) === '虹色'
        && targetOf(['宇宙']) === null
        && targetOf(['竜鱗', '宇宙']) === null
        && targetOf(['宇宙', '極光']) === null
        && targetOf(['宇宙', '泡']) === null
        && targetOf([]) === null);
      // 鑑定付与表: 21段階・単調減少・期待値が印刷機に戻らない
      const appTable = srvMut.APPRAISE_FROM_NONE;
      const appTotal = appTable.reduce((a, b) => a + b, 0);
      const appEv = 1 - appTotal + appTable.reduce(
        (a, p, i) => a + p * VARIANTS[i + 1][1], 0);
      check('鑑定付与表は新変異含む21段階・単調減少・期待倍率約1.159',
        appTable.length === VARIANTS.length - 1
        && appTable.every((p, i) => i === 0 || p < appTable[i - 1])
        && appTotal > 0.20 && appTotal < 0.215
        && Math.abs(appEv - 1.159) < 0.005,
        `total=${appTotal.toFixed(4)} ev=${appEv.toFixed(4)}`);
      // 管理者指定: 2つ指定・同種拒否・新変異
      const adminDouble = srvMut.adminFishFromSpec(
        { name: 'アジ', variant: '月光', variant2: '紅葉', size: 30 });
      const adminSame = srvMut.adminFishFromSpec(
        { name: 'アジ', variant: '宇宙', variant2: '宇宙', size: 30 });
      check('管理者指定で変異2つ（新変異含む）を付けられ同種は拒否',
        !adminDouble.error && adminDouble.fish.mutations.length === 2
        && adminDouble.spec.variant === '月光'
        && adminDouble.spec.variant2 === '紅葉'
        && Math.abs(adminDouble.fish.mutationMult - 59.4) > 1
        && adminDouble.fish.mutationMult === 30
        && !!adminSame.error,
        JSON.stringify(adminDouble.spec));
      // エンチャント石: 0.8%・石拾い系で増加（env上書き時は除く）
      const stoneEnch = (id) => srvMut.ENCHANTS.find((e) => e.id === id);
      check('エンチャント石は0.8%で石拾い系エンチャントで増える',
        (process.env.FISHING_STONE_RATE
          || Math.abs(srvMut.STONE_RATE - 0.008) < 1e-12)
        && stoneEnch('stone1').effects.stoneMult === 2
        && stoneEnch('stone2').effects.stoneMult === 3.5
        && stoneEnch('stone3').effects.stoneMult === 6,
        `stoneRate=${srvMut.STONE_RATE}`);
    }
  }
  check('再接続時の釣り状態同期・待機中Shake・取引二重押しガードが配信される',
    page.includes('syncMyState(p.state, true)')
    && page.includes('syncMyState(d.player.state, true)')
    && page.includes('待機中はボタンもSpaceもShake')
    && !page.includes('ボタンは早合わせ')
    && page.includes('withTradeBusy')
    && page.includes("withTradeBusy(() => apiJson('/api/quests/accept'"));
  check('再入室の競合対策（prev申告・旧ID宛kicked無視・再入室リトライ）が配信される',
    page.includes('prevPlayerId: me ? me.playerId : undefined')
    && page.includes('旧セッション宛の遅延イベント')
    && page.includes('再入室そのものを少し待ってリトライする')
    && page.includes('この画面から入り直せるよ')
    && page.includes('自動リトライする')
    && page.includes('入室に失敗しました（エラー'));
  check('幽霊アバター対策（heartbeat照合・ping無音検知・pagehide退室）が配信される',
    page.includes('sendHeartbeat') && page.includes("on('ping'")
    && page.includes('leftIds') && page.includes("addEventListener('pagehide'"));

  const adminGuestPage = await fetch(BASE + '/admin');
  check('未設定環境でも管理画面ページは配信される',
    adminGuestPage.status === 200
    && (await adminGuestPage.text()).includes('よりみち釣り 管理画面'));
  const adminGuestState = await fetch(BASE + '/api/admin/world/state');
  check('権限なしの管理画面state取得は403', adminGuestState.status === 403);

  // ---- Discordログイン（未設定環境ではゲストで完全動作） ----
  const meGuest = await (await fetch(BASE + '/api/me')).json();
  check('未設定環境の/api/meはconfigured:false',
    meGuest.ok === true && meGuest.configured === false && meGuest.user === null,
    JSON.stringify(meGuest));
  const saveGuest = await fetch(BASE + '/api/save');
  check('未ログインのGET /api/saveは401', saveGuest.status === 401);
  const putGuest = await fetch(BASE + '/api/save', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ coins: 1 }),
  });
  check('未ログインのPUT /api/saveは401', putGuest.status === 401);
  const authGuest = await fetch(BASE + '/auth/discord', { redirect: 'manual' });
  check('未設定環境の/auth/discordは503', authGuest.status === 503);
  const logoutGuest = await fetch(BASE + '/auth/logout', { method: 'POST' });
  check('ログアウトはクッキー削除して200',
    logoutGuest.status === 200
    && (logoutGuest.headers.get('set-cookie') || '').includes('fishing_session=;'));

  // ---- Discordログイン（ダミー設定環境。外部通信はDB到達不可のみ） ----
  const AUTH_PORT = PORT + 1;
  const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;
  const authServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(AUTH_PORT),
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'test-client-secret',
      TURSO_DATABASE_URL: 'https://127.0.0.1:9',
      TURSO_AUTH_TOKEN: 'test-turso-token',
      SESSION_SECRET: 'test-session-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let authHealth = null;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(AUTH_BASE + '/api/health');
        if (res.ok) { authHealth = await res.json(); break; }
      } catch (_) {}
      await sleep(100);
    }
    check('設定済み環境も起動する', authHealth && authHealth.ok === true);
    const meConfigured = await (await fetch(AUTH_BASE + '/api/me')).json();
    check('設定済み環境の/api/meはconfigured:true・未ログイン',
      meConfigured.configured === true && meConfigured.user === null,
      JSON.stringify(meConfigured));

    const authRedirect = await fetch(AUTH_BASE + '/auth/discord', { redirect: 'manual' });
    const location = authRedirect.headers.get('location') || '';
    const stateCookie = authRedirect.headers.get('set-cookie') || '';
    check('Discord認可URLへ302＋stateクッキー',
      authRedirect.status === 302
      && location.startsWith('https://discord.com/oauth2/authorize?')
      && location.includes('scope=identify')
      && decodeURIComponent(location).includes('/auth/discord/callback')
      && /[?&]state=[0-9a-f]+/.test(location)
      && stateCookie.includes('fishing_oauth_state=')
      && stateCookie.includes('HttpOnly'),
      location);

    const badCallback = await fetch(
      AUTH_BASE + '/auth/discord/callback?code=dummy&state=wrongstate',
      { redirect: 'manual', headers: { Cookie: 'fishing_oauth_state=otherstate' } });
    check('state不一致のコールバックはエラーへ戻す',
      badCallback.status === 302
      && (badCallback.headers.get('location') || '').includes('auth=error')
      && !(badCallback.headers.get('set-cookie') || '').includes('fishing_session=ey'));

    // 改ざんセッションクッキーは無効
    const payload = Buffer.from(JSON.stringify({
      id: '1113729501692698644', name: 'テスト', exp: Date.now() + 60000,
    })).toString('base64url');
    const tampered = `${payload}.${Buffer.from('tampered-signature').toString('base64url')}`;
    const meTampered = await (await fetch(AUTH_BASE + '/api/me', {
      headers: { Cookie: `fishing_session=${tampered}` },
    })).json();
    check('改ざんセッションクッキーは無効（user:null）', meTampered.user === null);
    const saveTampered = await fetch(AUTH_BASE + '/api/save', {
      headers: { Cookie: `fishing_session=${tampered}` },
    });
    check('改ざんセッションでの/api/saveは401', saveTampered.status === 401);

    // 正しい署名のセッションは有効（DB障害でも/api/meは返る）
    const sig = crypto.createHmac('sha256', 'test-session-secret')
      .update(payload).digest().toString('base64url');
    const validCookie = `fishing_session=${payload}.${sig}`;
    const meValid = await (await fetch(AUTH_BASE + '/api/me', {
      headers: { Cookie: validCookie },
    })).json();
    check('正しい署名のセッションは有効',
      meValid.user && meValid.user.id === '1113729501692698644'
      && meValid.user.name === 'テスト', JSON.stringify(meValid));
    const saveDbDown = await fetch(AUTH_BASE + '/api/save', {
      headers: { Cookie: validCookie },
    });
    check('DB障害時の/api/saveは500（ゲームは止まらない）', saveDbDown.status === 500);
    const healthAfterDbDown = await (await fetch(AUTH_BASE + '/api/health')).json();
    check('DB障害後もhealth応答', healthAfterDbDown.ok === true);
    // ログイン必須化：設定済み環境では未ログイン・改ざんセッションの入室は401
    const joinNoAuth = await fetch(AUTH_BASE + '/api/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ゲスト希望' }),
    });
    check('設定済み環境で未ログイン入室は401', joinNoAuth.status === 401);
    const joinTampered = await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `fishing_session=${tampered}` },
      body: JSON.stringify({ name: 'ゲスト希望' }),
    });
    check('設定済み環境で改ざんセッション入室は401', joinTampered.status === 401);
    // 正しいセッションなら入室可。名前はクライアント申告ではなくセッション名で固定
    const joinValidRes = await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({ name: 'なりすまし名前' }),
    });
    const joinValid = await joinValidRes.json().catch(() => ({}));
    check('設定済み環境でログイン入室可＋名前はDiscord表示名で固定',
      joinValidRes.status === 200 && joinValid.ok === true && joinValid.name === 'テスト',
      JSON.stringify(joinValid));

    // 同一Discordアカウントの二重入室防止：
    // 別アカウントの観測者を入れてから、同じセッションで再入室すると
    // 旧プレイヤーはkickedで切断され、人数は増えない
    const otherPayload = Buffer.from(JSON.stringify({
      id: '2223729501692698645', name: '別人', exp: Date.now() + 60000,
    })).toString('base64url');
    const otherSig = crypto.createHmac('sha256', 'test-session-secret')
      .update(otherPayload).digest().toString('base64url');
    const otherCookie = `fishing_session=${otherPayload}.${otherSig}`;
    const joinOther = await (await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: otherCookie },
      body: JSON.stringify({}),
    })).json().catch(() => ({}));
    const subOld = subscribe(joinValid, AUTH_BASE);
    const subOther = subscribe(joinOther, AUTH_BASE);
    const snapOld = await subOld.waitFor((e) => e.event === 'snapshot');
    await subOther.waitFor((e) => e.event === 'snapshot');
    check('snapshot・入室応答にDiscord IDが含まれない',
      !JSON.stringify(snapOld.data).includes('1113729501692698644')
      && !('discordId' in joinValid)
      && snapOld.data.players.every((p) => !('discordId' in p)));
    const joinAgainRes = await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({}),
    });
    const joinAgain = await joinAgainRes.json().catch(() => ({}));
    const kickedEv = await subOld.waitFor((e) => e.event === 'kicked').catch(() => null);
    check('同一アカウント再入室で旧プレイヤーへkicked配信',
      joinAgainRes.status === 200 && joinAgain.ok === true
      && joinAgain.playerId !== joinValid.playerId
      && !!kickedEv && kickedEv.data.reason === 'another_device',
      JSON.stringify(kickedEv && kickedEv.data));
    const oldStreamEnded = await Promise.race([
      subOld.ended, sleep(3000).then(() => false),
    ]);
    const authHealth2 = await (await fetch(AUTH_BASE + '/api/health')).json();
    check('再入室しても人数が増えず旧SSEが閉じる',
      authHealth2.players === 2 && oldStreamEnded === true,
      JSON.stringify(authHealth2));
    const oldHeartbeat = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinValid.playerId, token: joinValid.token, type: 'heartbeat',
      }),
    });
    const oldHeartbeatBody = await oldHeartbeat.json().catch(() => ({}));
    check('切断された旧プレイヤーのheartbeatは409＋kicked応答（再入室ループ防止）',
      oldHeartbeat.status === 409 && oldHeartbeatBody.kicked === true
      && typeof oldHeartbeatBody.message === 'string',
      JSON.stringify(oldHeartbeatBody));
    // heartbeat以外（move等）でも切断応答になる
    const oldMove = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinValid.playerId, token: joinValid.token, type: 'move', x: 0, z: 8,
      }),
    });
    const oldMoveBody = await oldMove.json().catch(() => ({}));
    check('切断された旧プレイヤーのmoveも409＋kicked応答',
      oldMove.status === 409 && oldMoveBody.kicked === true);
    // トークンが違う場合は切断応答を出さず通常401（存在を漏らさない）
    const oldBadToken = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinValid.playerId, token: 'wrong-token', type: 'heartbeat',
      }),
    });
    check('切断済みIDでもトークン不一致は通常401', oldBadToken.status === 401);
    // SSE再接続（/api/events）でも切断応答になる
    const oldEvents = await fetch(
      `${AUTH_BASE}/api/events?playerId=${joinValid.playerId}&token=${joinValid.token}`);
    const oldEventsBody = await oldEvents.json().catch(() => ({}));
    check('切断された旧プレイヤーのSSE再接続は409＋kicked応答',
      oldEvents.status === 409 && oldEventsBody.kicked === true);
    const leaveReplaced = await subOther.waitFor(
      (e) => e.event === 'leave' && e.data.id === joinValid.playerId).catch(() => null);
    const joinNewEv = await subOther.waitFor(
      (e) => e.event === 'join' && e.data.player.id === joinAgain.playerId).catch(() => null);
    check('他者へは置き換え退室（replaced）＋新入室が配信される',
      !!leaveReplaced && leaveReplaced.data.replaced === true && !!joinNewEv,
      JSON.stringify(leaveReplaced && leaveReplaced.data));
    const otherHeartbeat = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinOther.playerId, token: joinOther.token, type: 'heartbeat',
      }),
    });
    check('別アカウントは切断されない', otherHeartbeat.status === 200);

    // ---- 管理者専用スペクテーターモード ----
    // joinAgain=管理者ID、joinOther=別人。管理者以外は有効化拒否
    const actAuth = async (player, body) => {
      const res = await fetch(AUTH_BASE + '/api/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: player.playerId, token: player.token, ...body }),
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    check('入室応答で管理者だけisAdmin', joinAgain.isAdmin === true && joinOther.isAdmin === false,
      JSON.stringify({ a: joinAgain.isAdmin, b: joinOther.isAdmin }));
    const specDenied = await actAuth(joinOther, { type: 'spectator', on: true });
    check('管理者以外はスペクテーター有効化拒否', specDenied.status === 403,
      JSON.stringify(specDenied));
    const specOn = await actAuth(joinAgain, { type: 'spectator', on: true });
    const specLeave = await subOther.waitFor(
      (e) => e.event === 'leave' && e.data.id === joinAgain.playerId && e.data.replaced === true,
    ).catch(() => null);
    const healthSpec = await (await fetch(AUTH_BASE + '/api/health')).json();
    check('管理者はスペクテーター化でき人数から外れる',
      specOn.status === 200 && specOn.data.spectator === true && specOn.data.count === 1
      && !!specLeave && healthSpec.players === 1,
      JSON.stringify({ specOn: specOn.data, healthSpec }));
    // スペクテーター中に新規入室した人のsnapshotに管理者は現れない
    const thirdPayload = Buffer.from(JSON.stringify({
      id: '4443729501692698647', name: '三人目', exp: Date.now() + 60000,
    })).toString('base64url');
    const thirdSig = crypto.createHmac('sha256', 'test-session-secret')
      .update(thirdPayload).digest().toString('base64url');
    const joinThird = await (await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `fishing_session=${thirdPayload}.${thirdSig}`,
      },
      body: JSON.stringify({}),
    })).json().catch(() => ({}));
    const subThird = subscribe(joinThird, AUTH_BASE);
    const snapThird = await subThird.waitFor((e) => e.event === 'snapshot');
    check('スペクテーターは他者snapshotに現れず人数にも入らない',
      snapThird.data.count === 2
      && !snapThird.data.players.some((pl) => pl.id === joinAgain.playerId)
      && snapThird.data.players.length === 2,
      JSON.stringify(snapThird.data));
    const specCast = await actAuth(joinAgain, { type: 'cast', rodId: 'wood', power: 50 });
    const specSail = await actAuth(joinAgain, { type: 'boat_launch', boatId: 'woodboat' });
    const specChat = await actAuth(joinAgain, { type: 'chat', text: '観察中' });
    check('スペクテーター中はキャスト・船が拒否されチャットは可',
      specCast.status === 409 && specSail.status === 409 && specChat.status === 200,
      JSON.stringify({ specCast: specCast.status, specSail: specSail.status, specChat: specChat.status }));
    const specSell = await fetch(AUTH_BASE + '/api/wallet/sell', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({ bagIds: [1], txId: 'spec-sell' }),
    });
    check('スペクテーター中は売却も拒否', specSell.status === 409);
    const specOff = await actAuth(joinAgain, { type: 'spectator', on: false });
    const specJoinBack = await subOther.waitFor(
      (e) => e.event === 'join' && e.data.player.id === joinAgain.playerId && e.data.silent === true,
    ).catch(() => null);
    const healthBack = await (await fetch(AUTH_BASE + '/api/health')).json();
    check('スペクテーターOFFで再び現れて人数に戻る',
      specOff.status === 200 && specOff.data.spectator === false && specOff.data.count === 3
      && !!specJoinBack && healthBack.players === 3,
      JSON.stringify({ specOff: specOff.data, healthBack }));

    // ---- 管理者Fly・TP（姿が見えたまま飛ぶ／島・人へ移動） ----
    const flyDenied = await actAuth(joinOther, { type: 'fly', on: true });
    const tpDenied = await actAuth(joinOther, { type: 'teleport', islandId: 'yunagi' });
    check('管理者以外はFly・TPが拒否される',
      flyDenied.status === 403 && tpDenied.status === 403,
      JSON.stringify([flyDenied.status, tpDenied.status]));
    const flyOn = await actAuth(joinAgain, { type: 'fly', on: true });
    const flyStateEv = await subOther.waitFor(
      (e) => e.event === 'state' && e.data.id === joinAgain.playerId && e.data.flying === true,
    ).catch(() => null);
    check('管理者はFlyでき、他者へも飛行状態が配信される（不可視にならない）',
      flyOn.status === 200 && flyOn.data.flying === true && flyOn.data.flyY > 0
      && !!flyStateEv,
      JSON.stringify(flyOn.data));
    const specWhileFly = await actAuth(joinAgain, { type: 'spectator', on: true });
    const flyCast = await actAuth(joinAgain, { type: 'cast', rodId: 'wood', power: 50 });
    check('Fly中はスペクテーター化とキャストが拒否される',
      specWhileFly.status === 409 && flyCast.status === 409,
      JSON.stringify([specWhileFly.status, flyCast.status]));
    await sleep(120);
    const flyMove = await actAuth(joinAgain, {
      type: 'move', x: flyOn.data.x + 100, z: flyOn.data.z, y: 99,
      rotY: 0, moving: true,
    });
    check('Fly移動は海上へ出られ、水平速度と上昇速度に上限が掛かる',
      flyMove.status === 200 && flyMove.data.flying === true
      && flyMove.data.x > flyOn.data.x && flyMove.data.x < flyOn.data.x + 10
      && flyMove.data.flyY > flyOn.data.flyY && flyMove.data.flyY < 8,
      JSON.stringify(flyMove.data));
    const tpIsland = await actAuth(joinAgain, { type: 'teleport', islandId: 'yunagi' });
    const tpStateEv = await subOther.waitFor(
      (e) => e.event === 'state' && e.data.id === joinAgain.playerId
        && e.data.x === 325 && e.data.z === 36,
    ).catch(() => null);
    check('島へTPするとその島の広場へ移動し他者へ配信される',
      tpIsland.status === 200 && tpIsland.data.island === 'yunagi'
      && tpIsland.data.x === 325 && tpIsland.data.z === 36 && !!tpStateEv,
      JSON.stringify(tpIsland.data));
    const tpBad = await actAuth(joinAgain, { type: 'teleport', islandId: 'ない島' });
    const tpPlayer = await actAuth(joinAgain, {
      type: 'teleport', targetPlayerId: joinOther.playerId,
    });
    check('存在しない島へのTPは400、他プレイヤーの近くへTPできる',
      tpBad.status === 400 && tpPlayer.status === 200
      && tpPlayer.data.island === 'home',
      JSON.stringify([tpBad.status, tpPlayer.data]));
    const flyOff = await actAuth(joinAgain, { type: 'fly', on: false });
    check('Fly OFFで地面（歩行範囲内）に戻る',
      flyOff.status === 200 && flyOff.data.flying === false && flyOff.data.flyY === 0
      && Math.abs(flyOff.data.x) <= 99 && flyOff.data.z >= -0.6 && flyOff.data.z <= 135.6,
      JSON.stringify(flyOff.data));
    subThird.close();
    subOld.close();
    subOther.close();

    // 同じ画面からの明示的な再入室（prevPlayerId/prevToken一致）は
    // 「別端末」扱いにせず静かに置き換える。旧IDのheartbeatは
    // kicked 409ではなく通常401になり、新セッションはそのまま遊べる
    const joinPrev1 = await (await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({}),
    })).json().catch(() => ({}));
    const healthPrev1 = await (await fetch(AUTH_BASE + '/api/health')).json();
    const joinPrev2Res = await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({
        prevPlayerId: joinPrev1.playerId, prevToken: joinPrev1.token,
      }),
    });
    const joinPrev2 = await joinPrev2Res.json().catch(() => ({}));
    const prevOldHb = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinPrev1.playerId, token: joinPrev1.token, type: 'heartbeat',
      }),
    });
    const prevNewHb = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinPrev2.playerId, token: joinPrev2.token, type: 'heartbeat',
      }),
    });
    const healthPrev2 = await (await fetch(AUTH_BASE + '/api/health')).json();
    check('同じ画面からの再入室は静かに置き換わり旧IDは401・新IDは継続可',
      joinPrev2Res.status === 200 && joinPrev2.ok === true
      && joinPrev2.playerId !== joinPrev1.playerId
      && prevOldHb.status === 401 && prevNewHb.status === 200
      && healthPrev2.players === healthPrev1.players,
      JSON.stringify({ old: prevOldHb.status, neu: prevNewHb.status,
        before: healthPrev1.players, after: healthPrev2.players }));
    // prev申告があってもトークンが違えば別端末扱い（kicked記録が残る）
    const joinPrev3 = await (await fetch(AUTH_BASE + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({
        prevPlayerId: joinPrev2.playerId, prevToken: 'wrong-token',
      }),
    })).json().catch(() => ({}));
    const prevBadHb = await fetch(AUTH_BASE + '/api/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: joinPrev2.playerId, token: joinPrev2.token, type: 'heartbeat',
      }),
    });
    check('prevトークン不一致の再入室は別端末扱いで旧IDは409 kicked',
      !!joinPrev3.playerId && prevBadHb.status === 409,
      JSON.stringify({ status: prevBadHb.status }));

    const putBadSave = await fetch(AUTH_BASE + '/api/save', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: validCookie },
      body: JSON.stringify({ coins: 'たくさん' }),
    });
    check('型が不正なセーブPUTは400', putBadSave.status === 400);
  } finally {
    authServer.kill();
  }

  // ---- Discordログイン（Cloudflareリレー経由。モックリレーで外部通信なし） ----
  // AUTH_RELAY_URL設定時はトークン交換とユーザー取得がリレーへ行くこと、
  // x-relay-key=SHA-256 hex(Client Secret) が付くこと、429リトライと
  // 末尾スラッシュ正規化を確認する。DBは到達不可なので最後はreason=dbになる
  // （= トークン交換とユーザー取得までは成功した証拠）。
  const relayCalls = [];
  let tokenCallCount = 0;
  const relayServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (_) { /* 空扱い */ }
      relayCalls.push({
        path: req.url, method: req.method,
        relayKey: req.headers['x-relay-key'] || '', body,
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/token') {
        tokenCallCount++;
        if (tokenCallCount === 1) { // 429→リトライ確認用
          res.writeHead(429, { 'retry-after': '0' });
          return res.end(JSON.stringify({ message: 'rate limited' }));
        }
        res.writeHead(200);
        return res.end(JSON.stringify({ access_token: 'dummy-access-token' }));
      }
      if (req.url === '/me') {
        res.writeHead(200);
        return res.end(JSON.stringify({ id: '1113729501692698644', global_name: 'リレーテスト' }));
      }
      res.writeHead(404);
      return res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));
  const RELAY_PORT = relayServer.address().port;
  const RELAY_AUTH_PORT = PORT + 2;
  const RELAY_AUTH_BASE = `http://127.0.0.1:${RELAY_AUTH_PORT}`;
  const relayAuthServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(RELAY_AUTH_PORT),
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'test-client-secret',
      TURSO_DATABASE_URL: 'https://127.0.0.1:9',
      TURSO_AUTH_TOKEN: 'test-turso-token',
      SESSION_SECRET: 'test-session-secret',
      AUTH_RELAY_URL: `http://127.0.0.1:${RELAY_PORT}///`, // 末尾スラッシュ正規化も確認
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let relayHealth = null;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(RELAY_AUTH_BASE + '/api/health');
        if (res.ok) { relayHealth = await res.json(); break; }
      } catch (_) {}
      await sleep(100);
    }
    check('リレー設定済み環境も起動する', relayHealth && relayHealth.ok === true);

    const relayRedirect = await fetch(RELAY_AUTH_BASE + '/auth/discord', { redirect: 'manual' });
    const relayLocation = relayRedirect.headers.get('location') || '';
    const stateMatch = relayLocation.match(/[?&]state=([0-9a-f]+)/);
    const relayState = stateMatch ? stateMatch[1] : '';
    const relayCallback = await fetch(
      `${RELAY_AUTH_BASE}/auth/discord/callback?code=dummy-code&state=${relayState}`,
      { redirect: 'manual', headers: { Cookie: `fishing_oauth_state=${relayState}` } });
    const callbackLocation = relayCallback.headers.get('location') || '';
    check('リレー経由でトークン交換＋ユーザー取得まで進む（DB障害でreason=db）',
      relayCallback.status === 302 && callbackLocation.includes('reason=db'),
      callbackLocation);

    const tokenCalls = relayCalls.filter((c) => c.path === '/token');
    const meCalls = relayCalls.filter((c) => c.path === '/me');
    const expectRelayKey = crypto.createHash('sha256')
      .update('test-client-secret').digest('hex');
    check('リレーの/tokenが429リトライ含め2回・末尾スラッシュ正規化済み',
      tokenCalls.length === 2 && relayCalls.every((c) => !c.path.startsWith('//')),
      JSON.stringify(relayCalls.map((c) => c.path)));
    check('リレーへx-relay-key（SHA-256 hex）とcode/redirect_uriを送る',
      tokenCalls.length > 0
      && tokenCalls.every((c) => c.method === 'POST' && c.relayKey === expectRelayKey
        && c.body.code === 'dummy-code'
        && String(c.body.redirect_uri || '').endsWith('/auth/discord/callback')),
      JSON.stringify(tokenCalls));
    check('リレーの/meへaccess_tokenを送る',
      meCalls.length === 1 && meCalls[0].relayKey === expectRelayKey
      && meCalls[0].body.access_token === 'dummy-access-token',
      JSON.stringify(meCalls));
  } finally {
    relayAuthServer.kill();
    relayServer.close();
  }

  // ---- コイン統一（財布・売却・購入・Bot同期。メモリストアで外部通信なし） ----
  const WALLET_PORT = PORT + 3;
  const WALLET_BASE = `http://127.0.0.1:${WALLET_PORT}`;
  const walletServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(WALLET_PORT),
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'test-client-secret',
      TURSO_DATABASE_URL: 'https://127.0.0.1:9',
      TURSO_AUTH_TOKEN: 'test-turso-token',
      SESSION_SECRET: 'test-session-secret',
      FISHING_WALLET_STORE: 'memory',
      // 観戦スペース管理APIのテストキー（'test-space-admin-key'のSHA-256）
      SPACE_ADMIN_KEY_SHA256:
        'a7d906f0696e4a94da30ca3e9c55fbac27971a59b50f9227de713be852bb1579',
      COIN_SYNC_SECRET: 'test-sync-secret',
      FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '400',
      FISHING_BOAT_SPEED_MULT: '20',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let walletHealth = null;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(WALLET_BASE + '/api/health');
        if (res.ok) { walletHealth = await res.json(); break; }
      } catch (_) {}
      await sleep(100);
    }
    check('コイン統一サーバー起動', walletHealth && walletHealth.ok === true);
    const wPayload = Buffer.from(JSON.stringify({
      id: '3333729501692698646', name: '財布テスト', exp: Date.now() + 900000,
    })).toString('base64url');
    const wSig = crypto.createHmac('sha256', 'test-session-secret')
      .update(wPayload).digest().toString('base64url');
    const wCookie = `fishing_session=${wPayload}.${wSig}`;
    const wFetch = async (pathname, opts = {}) => {
      const res = await fetch(WALLET_BASE + pathname, {
        ...opts,
        headers: { 'Content-Type': 'application/json', Cookie: wCookie, ...(opts.headers || {}) },
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const walletNoAuth = await fetch(WALLET_BASE + '/api/wallet');
    check('未ログインの財布取得は401', walletNoAuth.status === 401);

    // ---- ワンタイムログインリンク（Discordの /3d釣り・遊ぶボタン） ----
    const makeLoginToken = (overrides = {}, secret = 'test-sync-secret') => {
      const payload = Buffer.from(JSON.stringify({
        uid: '4443729501692698647', name: 'リンクテスト',
        exp: Math.floor(Date.now() / 1000) + 300,
        nonce: crypto.randomBytes(16).toString('hex'),
        ...overrides,
      })).toString('base64url');
      const sig = crypto.createHmac('sha256', secret)
        .update('fishing-login-link.' + payload).digest().toString('base64url');
      return `${payload}.${sig}`;
    };
    const linkToken = makeLoginToken();
    // GETは確認ページを返すだけでnonceを消費しない
    // （Discordの先読み・プレビューが先に叩いても使えなくならない）
    const linkPage = await fetch(
      WALLET_BASE + '/auth/link?t=' + encodeURIComponent(linkToken),
      { redirect: 'manual' });
    const linkPageHtml = await linkPage.text();
    check('ワンタイムリンクのGETは確認ページを返しセッションを発行しない',
      linkPage.status === 200
      && linkPageHtml.includes('🎣 釣りに入る')
      && linkPageHtml.includes('リンクテスト')
      && !(linkPage.headers.get('set-cookie') || '')
        .includes('fishing_session=ey'),
      `${linkPage.status}`);
    const linkPrefetch = await fetch(
      WALLET_BASE + '/auth/link?t=' + encodeURIComponent(linkToken),
      { redirect: 'manual' });
    const linkPrefetchHtml = await linkPrefetch.text();
    check('先読みでGETを繰り返してもリンクは消費されない',
      linkPrefetch.status === 200
      && linkPrefetchHtml.includes('🎣 釣りに入る'));
    // ボタン押下（POST）で初めてログインが確定する
    const linkLogin = await fetch(WALLET_BASE + '/auth/link', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ t: linkToken }).toString(),
    });
    const linkCookie = linkLogin.headers.get('set-cookie') || '';
    check('確認ボタンのPOSTでログインできセッションが発行される',
      linkLogin.status === 302
      && (linkLogin.headers.get('location') || '').includes('auth=ok')
      && linkCookie.includes('fishing_session=ey')
      && linkCookie.includes('HttpOnly'),
      `${linkLogin.status} ${linkLogin.headers.get('location')}`);
    const linkSession = linkCookie.split(';')[0];
    const meLink = await (await fetch(WALLET_BASE + '/api/me', {
      headers: { Cookie: linkSession },
    })).json();
    check('リンクログインのセッションで本人として認識される',
      meLink.user && meLink.user.id === '4443729501692698647'
      && meLink.user.name === 'リンクテスト', JSON.stringify(meLink));
    const linkReuse = await fetch(WALLET_BASE + '/auth/link', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ t: linkToken }).toString(),
    });
    const linkReuseHtml = await linkReuse.text();
    check('ワンタイムリンクの再利用（POST）は拒否される',
      linkReuse.status === 200
      && linkReuseHtml.includes('もう使われている')
      && !(linkReuse.headers.get('set-cookie') || '')
        .includes('fishing_session=ey'),
      `${linkReuse.status}`);
    const linkUsedPage = await fetch(
      WALLET_BASE + '/auth/link?t=' + encodeURIComponent(linkToken),
      { redirect: 'manual' });
    const linkUsedHtml = await linkUsedPage.text();
    check('使用済みリンクのGETは理由を表示する',
      linkUsedPage.status === 200
      && linkUsedHtml.includes('もう使われている')
      && !linkUsedHtml.includes('🎣 釣りに入る'));
    const expiredToken = makeLoginToken({
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    const linkExpired = await fetch(
      WALLET_BASE + '/auth/link?t=' + encodeURIComponent(expiredToken),
      { redirect: 'manual' });
    const linkExpiredHtml = await linkExpired.text();
    check('期限切れのログインリンクは拒否される',
      linkExpired.status === 200
      && linkExpiredHtml.includes('期限が切れ')
      && !(linkExpired.headers.get('set-cookie') || '')
        .includes('fishing_session=ey'));
    const forgedToken = makeLoginToken({}, 'wrong-secret');
    const linkForged = await fetch(WALLET_BASE + '/auth/link', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ t: forgedToken }).toString(),
    });
    const linkForgedHtml = await linkForged.text();
    check('改ざん（別秘密で署名）ログインリンクは拒否される',
      linkForged.status === 200
      && linkForgedHtml.includes('正しくない')
      && !(linkForged.headers.get('set-cookie') || '')
        .includes('fishing_session=ey'));
    const longToken = makeLoginToken({
      exp: Math.floor(Date.now() / 1000) + 86400,
    });
    const linkLong = await fetch(
      WALLET_BASE + '/auth/link?t=' + encodeURIComponent(longToken),
      { redirect: 'manual' });
    const linkLongHtml = await linkLong.text();
    check('期限が長すぎるログインリンクは拒否される',
      linkLong.status === 200
      && linkLongHtml.includes('正しくない')
      && !linkLongHtml.includes('🎣 釣りに入る'));

    // 旧Webコイン＋旧バッグの移行は終了（申告しても入金・魚追加なし）
    const init1 = await wFetch('/api/wallet/init', {
      method: 'POST',
      body: JSON.stringify({
        legacyCoins: 125,
        legacyBag: [{ name: 'アジ', price: 28, size: 27, rarity: 'コモン' },
                    { name: '存在しない魚', price: 99999, size: 10 }],
      }),
    });
    check('旧コイン・旧バッグを申告しても入金・魚追加されない',
      init1.status === 200 && init1.data.balance === 0
      && init1.data.migratedCoins === 0 && init1.data.migratedFish === 0
      && init1.data.bag.length === 0,
      JSON.stringify(init1.data));
    const init2 = await wFetch('/api/wallet/init', {
      method: 'POST',
      body: JSON.stringify({ legacyCoins: 9999, legacyBag: [] }),
    });
    check('移行済み扱いになり再申告でも増えない',
      init2.data.migratedAlready === true && init2.data.balance === 0,
      JSON.stringify(init2.data));

    // 購入は入室中プレイヤーの現在島・レベルでサーバー検証される
    const joinLow = await wFetch('/api/join', {
      method: 'POST', body: JSON.stringify({ level: 1 }),
    });
    const buyLocked = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'bamboo', txId: 'buy:locked1' }),
    });
    check('必要レベル不足では竿を買えない（サーバー検証）',
      joinLow.data.ok === true && buyLocked.status === 409
      && String(buyLocked.data.error).includes('Lv2'),
      JSON.stringify(buyLocked.data));
    const joinHigh = await wFetch('/api/join', {
      method: 'POST', body: JSON.stringify({ level: 15 }),
    });
    let wp = joinHigh.data;
    const hugeMove = await wFetch('/api/action', {
      method: 'POST',
      body: JSON.stringify({
        playerId: wp.playerId, token: wp.token, type: 'move',
        x: 1e308, z: -1e308, rotY: 1e308, moving: true,
      }),
    });
    check('極端な座標・向きのmoveでも有限な位置・向きで応答する',
      hugeMove.status === 200 && hugeMove.data.ok === true
      && Number.isFinite(hugeMove.data.x) && Number.isFinite(hugeMove.data.z)
      && Number.isFinite(hugeMove.data.rotY)
      && Math.abs(hugeMove.data.rotY) <= Math.PI,
      JSON.stringify(hugeMove.data));
    // 残高不足では買えない
    const buyShort = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'bamboo', txId: 'buy:short1' }),
    });
    check('残高不足で購入不可', buyShort.status === 400
      && buyShort.data.balance === 0, JSON.stringify(buyShort.data));

    // Bot同期：認証なし401、ありで台帳取得→確定残高反映
    const pendingNoAuth = await fetch(WALLET_BASE + '/api/coin-sync/pending');
    check('同期APIは共有秘密なしで401', pendingNoAuth.status === 401);
    const syncHeaders = { 'x-coin-sync-secret': 'test-sync-secret' };
    const pending1 = await (await fetch(WALLET_BASE + '/api/coin-sync/pending',
      { headers: syncHeaders })).json();
    check('同期台帳に移行分は載らない＋財布一覧',
      pending1.ok === true && pending1.entries.length === 0
      && pending1.wallets.some((w) => w.id === '3333729501692698646'),
      JSON.stringify(pending1));
    const confirm1 = await fetch(WALLET_BASE + '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        users: [{ id: '3333729501692698646', name: '財布テスト', balance: 1000 }],
        ackTxIds: pending1.entries.map((e) => e.txId),
      }),
    });
    check('同期confirm受付', confirm1.status === 200);
    const walletAfterSync = await wFetch('/api/wallet');
    check('確定残高が反映され未同期が消える',
      walletAfterSync.data.balance === 1000
      && walletAfterSync.data.confirmedBalance === 1000
      && walletAfterSync.data.pendingDelta === 0,
      JSON.stringify(walletAfterSync.data));

    // 購入で減る＋同じ取引IDは冪等
    const buy1 = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'bamboo', txId: 'buy:test1' }),
    });
    check('竿購入で残高が減る（サーバー価格）',
      buy1.status === 200 && buy1.data.balance === 700 && buy1.data.spent === 300,
      JSON.stringify(buy1.data));
    const buyDup = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'bamboo', txId: 'buy:test1' }),
    });
    check('同じ取引IDの再送は二重に減らない',
      buyDup.data.duplicate === true && buyDup.data.balance === 700,
      JSON.stringify(buyDup.data));

    const buyReuseItem = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'bait', itemId: 'worm', packs: 1, txId: 'buy:test1' }),
    });
    const w2Payload = Buffer.from(JSON.stringify({
      id: '3333729501692698647', name: '財布テスト2', exp: Date.now() + 900000,
    })).toString('base64url');
    const w2Sig = crypto.createHmac('sha256', 'test-session-secret')
      .update(w2Payload).digest().toString('base64url');
    const buyReuseUser = await fetch(WALLET_BASE + '/api/wallet/buy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `fishing_session=${w2Payload}.${w2Sig}`,
      },
      body: JSON.stringify({ kind: 'rod', itemId: 'bamboo', txId: 'buy:test1' }),
    });
    const walletAfterReuse = await wFetch('/api/wallet');
    check('取引IDの別商品・別ユーザー再利用は409で無料購入にならない',
      buyReuseItem.status === 409 && buyReuseUser.status === 409
      && walletAfterReuse.data.balance === 700,
      JSON.stringify([buyReuseItem.data, buyReuseUser.status,
        walletAfterReuse.data.balance]));

    // 島限定商品は販売島以外では買えない（竿・餌・船）
    const buyCoralHome = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'coral', txId: 'buy:coralhome' }),
    });
    const buyLavaBaitHome = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'bait', itemId: 'lavaworm', packs: 1, txId: 'buy:lavabaithome' }),
    });
    const buyLavaJetHome = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'boat', itemId: 'lavajet', txId: 'buy:lavajethome' }),
    });
    check('島限定の竿・餌・船は販売島以外で買えない',
      buyCoralHome.status === 409 && String(buyCoralHome.data.error).includes('珊瑚島')
      && buyLavaBaitHome.status === 409 && String(buyLavaBaitHome.data.error).includes('火山島')
      && buyLavaJetHome.status === 409 && String(buyLavaJetHome.data.error).includes('火山島'),
      JSON.stringify([buyCoralHome.data, buyLavaBaitHome.data, buyLavaJetHome.data]));

    // 記録のない魚は売れない／記録のある魚は売れて増える
    const sellFake = await wFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ fishIds: ['deadbeefdeadbeef'], txId: 'sell:fake1' }),
    });
    check('記録のない魚は売れない', sellFake.status === 400,
      JSON.stringify(sellFake.data));
    // 釣った魚がサーバーバッグに記録され、売れる（入室済みプレイヤーを使う）
    const wAct = (type, extra = {}) => wFetch('/api/action', {
      method: 'POST',
      body: JSON.stringify({ playerId: wp.playerId, token: wp.token, type, ...extra }),
    });
    let wPos = { x: wp.x, z: wp.z };
    for (let i = 0; i < 160 && Math.hypot(wPos.x, wPos.z) > 0.3; i++) {
      const dx = 0 - wPos.x, dz = 0 - wPos.z; // 桟橋北端（パワー50で海に届く）
      const d = Math.hypot(dx, dz);
      const step = Math.min(1.7, d);
      // 障害物で進めないときは横へずらして迂回する
      const side = i % 3 === 2 ? 0.9 : 0;
      const mv = await wAct('move', {
        x: wPos.x + dx / d * step - dz / d * side,
        z: wPos.z + dz / d * step + dx / d * side,
        rotY: 0, moving: true,
      });
      wPos = { x: mv.data.x, z: mv.data.z };
      await sleep(80);
    }
    const wCast = await wAct('cast', { rodId: 'wood', power: 50 });
    check('財布テスト用キャスト受付', wCast.data.ok === true, JSON.stringify(wCast.data));
    await sleep((wCast.data.biteInMs || 400) + 60);
    const wHook = await wAct('hook');
    check('財布テスト用フッキング', wHook.data.hooked === true, JSON.stringify(wHook.data));
    await sleep((wHook.data.minReelMs || 1500) + 100);
    const reelParallel = await Promise.all([
      wAct('reel_result', { success: true }),
      wAct('reel_result', { success: true }),
    ]);
    const wReel = reelParallel.find((r) => r.data.caught === true) || reelParallel[0];
    check('reel_result並行送信でも魚は1匹だけバッグに入る',
      reelParallel.filter((r) => r.data.caught === true).length === 1
      && reelParallel.some((r) => r.status === 409)
      && wReel.data.fish.bagged === true && wReel.data.fish.bagCount === 1,
      JSON.stringify(reelParallel.map((r) => [r.status, r.data.caught])));
    const walletWithFish = await wFetch('/api/wallet');
    check('バッグに釣った魚が入っている',
      walletWithFish.data.bag.length === 1
      && walletWithFish.data.bag[0].price === wReel.data.fish.price,
      JSON.stringify(walletWithFish.data.bag));
    const sellReuseBuyTx = await wFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ all: true, txId: 'buy:test1' }),
    });
    const walletAfterSellReuse = await wFetch('/api/wallet');
    check('購入の取引IDで売却しようとしても409で魚は消えない',
      sellReuseBuyTx.status === 409
      && walletAfterSellReuse.data.bag.length === 1
      && walletAfterSellReuse.data.balance === 700,
      JSON.stringify([sellReuseBuyTx.data, walletAfterSellReuse.data.balance,
        walletAfterSellReuse.data.bag.length]));
    const sellAll = await wFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ all: true, txId: 'sell:all1' }),
    });
    check('全部売りで釣果分が増える',
      sellAll.status === 200
      && sellAll.data.balance === 700 + wReel.data.fish.price
      && sellAll.data.bag.length === 0,
      JSON.stringify(sellAll.data));
    const sellAllDup = await wFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ all: true, txId: 'sell:all1' }),
    });
    const sellReuseParams = await wFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ fishIds: ['deadbeefdeadbeef'], txId: 'sell:all1' }),
    });
    check('売却の同一再送は冪等・内容違いの再利用は409',
      sellAllDup.data.duplicate === true
      && sellAllDup.data.balance === sellAll.data.balance
      && sellReuseParams.status === 409,
      JSON.stringify([sellAllDup.data.balance, sellReuseParams.status]));

    // 未同期台帳に購入・売却が溜まり、confirmで消える（冪等な再confirm含む）
    const pending2 = await (await fetch(WALLET_BASE + '/api/coin-sync/pending',
      { headers: syncHeaders })).json();
    check('未同期台帳に購入・売却が溜まる',
      pending2.entries.length === 2
      && pending2.entries.some((e) => e.kind === 'buy' && e.delta === -300)
      && pending2.entries.filter((e) => e.kind === 'sell').length === 1,
      JSON.stringify(pending2.entries));
    const confirmBody = {
      users: [{ id: '3333729501692698646', name: '財布テスト', balance: sellAll.data.balance }],
      ackTxIds: pending2.entries.map((e) => e.txId),
    };
    await fetch(WALLET_BASE + '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify(confirmBody),
    });
    await fetch(WALLET_BASE + '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify(confirmBody),
    });
    const pending3 = await (await fetch(WALLET_BASE + '/api/coin-sync/pending',
      { headers: syncHeaders })).json();
    const walletFinal = await wFetch('/api/wallet');
    check('confirm再送でも台帳は空・残高不変',
      pending3.entries.length === 0
      && walletFinal.data.balance === sellAll.data.balance
      && walletFinal.data.pendingDelta === 0,
      JSON.stringify({ pending3, walletFinal: walletFinal.data }));
    // ---- ワールド定義のリアルタイム追加（島・魚） ----
    const world0 = await (await fetch(WALLET_BASE + '/api/world')).json();
    check('ワールド定義配信（16島・必要レベル・魚数）',
      world0.ok === true && world0.islands.length === 16
      && world0.islands.find((i) => i.id === 'home').requiredLevel === 1
      && world0.islands.find((i) => i.id === 'yunagi').requiredLevel === 3
      && world0.islands.find((i) => i.id === 'hoshikuzu').requiredLevel === 6
      && world0.islands.find((i) => i.id === 'sango').requiredLevel === 8
      && world0.islands.find((i) => i.id === 'kazan').requiredLevel === 12
      && world0.islands.find((i) => i.id === 'yuki').requiredLevel === 15
      && world0.islands.find((i) => i.id === 'sakura').requiredLevel === 18
      && world0.islands.find((i) => i.id === 'kinoko').requiredLevel === 22
      && world0.islands.find((i) => i.id === 'rai').requiredLevel === 26
      && world0.islands.find((i) => i.id === 'ryu').requiredLevel === 30
      && world0.islands.find((i) => i.id === 'home').fish.length === 17
      && world0.islands.find((i) => i.id === 'sango').fish.length === 8
      && world0.islands.every((i) => i.fish.length >= 7 && (i.pondFish || []).length >= 4)
      && world0.islands.find((i) => i.id === 'yunagi').ox === 325
      && world0.islands.find((i) => i.id === 'kazan').ox === -387.5
      && !world0.islands.some((i) => i.id === '__deep'),
      JSON.stringify(world0.islands && world0.islands.map((i) => [i.id, i.requiredLevel, i.fish.length])));
    const allFishNames = world0.islands.flatMap(
      (i) => [...i.fish, ...(i.pondFish || [])].map((f) => f.name));
    check('魚は全209種で名前重複なし',
      allFishNames.length === 209
      && new Set(allFishNames).size === allFishNames.length,
      JSON.stringify({ total: allFishNames.length }));
    check('カタログ配信（竿16・餌13・船12）と島ごとの品揃え',
      world0.catalog && world0.catalog.rods.length === 16
      && world0.catalog.baits.length === 13 && world0.catalog.boats.length === 12
      && world0.catalog.rods.some((r) => r.id === 'volcano' && r.price === 15000)
      && world0.catalog.rods.some((r) => r.id === 'ryu' && r.level === 28)
      && world0.catalog.boats.some((b) => b.id === 'ryuboat' && b.speed === 54)
      && world0.islands.find((i) => i.id === 'home').shop.rods.join() === 'wood,bamboo'
      && world0.islands.find((i) => i.id === 'sango').shop.rods.includes('coral')
      && world0.islands.find((i) => i.id === 'kazan').shop.baits.includes('lavaworm')
      && world0.islands.find((i) => i.id === 'hoshikuzu').shop.boats.includes('staryacht')
      && world0.islands.find((i) => i.id === 'yuki').shop.rods.includes('ice')
      && world0.islands.find((i) => i.id === 'sakura').shop.baits.includes('sakuraebi')
      && world0.islands.find((i) => i.id === 'kinoko').shop.boats.includes('raiboat')
      && world0.islands.find((i) => i.id === 'rai').shop.rods.includes('ryu')
      && world0.islands.find((i) => i.id === 'ryu').shop.boats.includes('ryuboat')
      && !world0.islands.find((i) => i.id === 'home').shop.boats.includes('jet'),
      JSON.stringify(world0.catalog && world0.islands.map((i) => [i.id, i.shop])));
    check('餌カタログ（新価格・変異効果と有効島レベル上限）',
      world0.catalog.baits.some((b) => b.id === 'worm' && b.price === 5
        && b.mutationMult === 1.2 && b.mutationMaxLevel === 5)
      && world0.catalog.baits.some((b) => b.id === 'sakuraebi' && b.price === 85
        && b.mutationMult === 1.7 && b.mutationMaxLevel === 22)
      && world0.catalog.baits.some((b) => b.id === 'ryubait' && b.price === 170
        && b.mutationMult === 1.85 && b.mutationMaxLevel === 30)
      && world0.catalog.baits.every((b) => b.mutationMult > 1
        && b.mutationMaxLevel >= 5 && b.desc.includes('変異の出やすさ')),
      JSON.stringify(world0.catalog.baits));
    check('管理者限定竿はカタログにあるがどの島の品揃えにも入っていない',
      world0.catalog.rods.some((r) => r.id === 'admin' && r.price === 0 && r.level === 1 && r.luck === 275)
      && world0.islands.every((i) => !i.shop.rods.includes('admin')),
      JSON.stringify(world0.catalog.rods.map((r) => r.id)));
    check('管理者限定船はカタログにあるがどの島の品揃えにも入っていない',
      world0.catalog.boats.some((b) => b.id === 'adminboat' && b.price === 0 && b.level === 1 && b.speed === 64.8)
      && world0.islands.every((i) => !i.shop.boats.includes('adminboat')),
      JSON.stringify(world0.catalog.boats.map((b) => b.id)));
    {
      const newIds = ['shonyu', 'sakyu', 'momiji', 'kyokko', 'iseki', 'tenku'];
      const newIslands = newIds.map((id) => world0.islands.find((i) => i.id === id));
      const variantEv = 1.41976; // 二重変異込み実効期待倍率（サーバー定義から算出済み）
      const poolEv = (pool) => pool.reduce(
        (a, f) => a + f.weight * f.value * (f.maxCm > f.minCm ? 1.15 : 0.7), 0)
        / pool.reduce((a, f) => a + f.weight, 0) * variantEv;
      const seaEvs = newIslands.map((i) => poolEv(i.fish));
      const ryuEv = poolEv(world0.islands.find((i) => i.id === 'ryu').fish);
      check('新6島の定義（必要レベル・魚数・池の呼び名・解放条件・商人）',
        newIslands.every((i) => i && i.merchant && i.unlock && i.unlock.length >= 3
          && i.unlock.some((c) => c.type === 'level')
          && i.unlock.some((c) => c.type !== 'level')
          && i.pondFish.length === 4
          && i.fish.some((f) => f.rarity === 'シークレット')
          && i.pondFish.some((f) => f.rarity === 'シークレット'))
        && newIslands.map((i) => i.requiredLevel).join() === '32,34,36,38,41,44'
        && newIslands.map((i) => i.fish.length).join() === '7,7,8,8,8,8'
        && newIslands.map((i) => i.pondLabel).join()
          === '地下湖,オアシス,紅葉池,氷河湖,遺跡の泉,雲の池'
        && world0.islands.slice(0, 10).every((i) => !i.unlock)
        && world0.npcs.filter((n) => newIds.includes(n.islandId)).length === 6,
        JSON.stringify(newIslands.map((i) => i && [i.id, i.requiredLevel, i.fish.length])));
      check('新島の期待値は竜島の先で段階的に上がり最終島は約2,500まで',
        ryuEv > 1100 && ryuEv < 1350
        && seaEvs[0] > ryuEv
        && seaEvs.every((ev, i) => i === 0 || ev > seaEvs[i - 1])
        && seaEvs[5] > 2300 && seaEvs[5] < 2600
        && newIslands.every((i) => poolEv(i.pondFish) < poolEv(i.fish)),
        JSON.stringify({ ryuEv: Math.round(ryuEv), seaEvs: seaEvs.map(Math.round) }));
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);
      const srv = req(path.join(root, 'server.js'));
      const overlap = [];
      for (let a = 0; a < srv.ISLANDS.length; a++) {
        for (let b = a + 1; b < srv.ISLANDS.length; b++) {
          const A = srv.ISLANDS[a], B = srv.ISLANDS[b];
          if (Math.abs(A.ox - B.ox) < 201 && Math.abs(A.oz - B.oz) < 141) {
            overlap.push(A.id + '/' + B.id);
          }
        }
      }
      check('新島の配置（ポータル海域で船では到達できず、既存島と重ならない）',
        overlap.length === 0
        && newIslands.every((i) => i.portal === true && i.oz === 1800)
        && srv.ISLANDS.filter((i) => !i.portal)
          .every((i) => srv.isSea(i.ox + 40.5, i.oz - 7.5))
        && newIslands.every((i) => !srv.isSea(i.ox + 40.5, i.oz - 7.5)
          && !srv.isSea(i.ox, i.oz - 30)
          && srv.waterAt(i.ox, i.oz - 8)?.kind === 'sea'
          && srv.waterAt(i.ox - 57, i.oz + 99)?.kind === 'pond')
        && srv.validateSavedPosition({ island: 'shonyu', x: -300, z: -203, rotY: 0 })
          ?.x === -1000
        && newIslands.every((i) => Math.hypot(i.ox - 425, i.oz - 475) > 90),
        JSON.stringify(overlap));
      // 全ポータル島で桟橋（船着き場・中央）・南海岸・池の縁から
      // キャスト先（水面）が見つかること（SEA_BOUNDS外でも釣れる）
      check('全ポータル島の桟橋・海岸・池でキャスト先が見つかる',
        newIslands.every((i) =>
          srv.findCastTarget(i.ox + 40.5, i.oz + 4.5, 0, 100)?.kind === 'sea'
          && srv.findCastTarget(i.ox, i.oz, 0, 60)?.kind === 'sea'
          && srv.findCastTarget(i.ox + 75, i.oz + 12.6, 0, 60)?.kind === 'sea'
          && srv.findCastTarget(i.ox - 57, i.oz + 79.5, Math.PI, 60)?.kind === 'pond'),
        JSON.stringify(newIslands.map((i) => [i.id,
          srv.findCastTarget(i.ox + 40.5, i.oz + 4.5, 0, 100)?.kind,
          srv.findCastTarget(i.ox - 57, i.oz + 79.5, Math.PI, 60)?.kind])));
      // 深海足場（z=2400）は通常海域の外。船は南の境界沿いを自由に
      // 航行でき、足場へ乗り上げる経路はない。巨大魚も足場や渦の
      // 近くには出ない。クライアントは深海・水中ゾーンを中に入った
      // ときだけ表示し、海面では深海の渦だけが見える。
      const abyssPage = await (await fetch(WALLET_BASE + '/')).text();
      const giantSpot = srv.pickGiantSpot();
      check('深海足場が海面から見えず船を止めない（渦だけが入口）',
        srv.isSea(425, 745) === true
        && srv.resolveBoatMove({ x: 380, z: 745 }, { x: 470, z: 745 }).blocked === false
        && srv.isSea(srv.ABYSS_VORTEX.x, srv.ABYSS_VORTEX.z) === true
        && srv.isSea(550, 2400) === false
        && srv.giantSpotOk(550, 2400) === false
        && srv.giantSpotOk(srv.ABYSS_VORTEX.x, srv.ABYSS_VORTEX.z) === false
        && giantSpot && srv.giantSpotOk(giantSpot.x, giantSpot.z) === true
        && world0.abyss.vortex
        && world0.abyss.vortex.x === srv.ABYSS_VORTEX.x
        && abyssPage.includes("insideOnly: 'abyss'")
        && abyssPage.includes("insideOnly: 'deep'")
        && abyssPage.includes('🌀 深海の渦')
        && abyssPage.includes('🌀 深海へ潜る')
        && !abyssPage.includes('潜水ブイ'),
        JSON.stringify({ giantSpot, vortex: world0.abyss.vortex }));
      const shonyu = srv.ISLANDS.find((i) => i.id === 'shonyu');
      const lockedProg = srv.islandUnlockProgress(shonyu, {
        level: 50, questClaimed: 0,
        stats: { totalCatches: 0, mutantCatches: 0, species: {}, islandCatches: {} },
      });
      const openProg = srv.islandUnlockProgress(shonyu, {
        level: 30, questClaimed: 5,
        stats: { totalCatches: 300, mutantCatches: 0, species: {}, islandCatches: {} },
      });
      const iseki = srv.ISLANDS.find((i) => i.id === 'iseki');
      const ryuSpecies = {};
      const ryuIsl = srv.ISLANDS.find((i) => i.id === 'ryu');
      for (const f of ryuIsl.fish.concat(ryuIsl.pondFish).slice(0, 10)) {
        ryuSpecies[f.name] = 1;
      }
      const isekiProg = srv.islandUnlockProgress(iseki, {
        level: 38, questClaimed: 30,
        stats: { totalCatches: 0, mutantCatches: 0, species: ryuSpecies, islandCatches: {} },
      });
      check('解放判定（レベルだけでは開かず、サーバー記録の条件が揃うと開く）',
        lockedProg.unlocked === false
        && lockedProg.conditions[0].done === true
        && lockedProg.conditions[1].done === false
        && openProg.unlocked === true
        && isekiProg.unlocked === true
        && srv.islandUnlockProgress(srv.ISLANDS[0], {}).unlocked === true,
        JSON.stringify({ lockedProg, isekiProg }));
      check('新商品カタログ（上位の竿・餌・船）と販売島',
        world0.catalog.rods.some((r) => r.id === 'tenku' && r.price === 180000 && r.level === 42)
        && world0.catalog.baits.some((b) => b.id === 'tenkubait' && b.mutationMaxLevel === 44)
        && world0.catalog.boats.some((b) => b.id === 'tenkuboat' && b.speed === 62.1)
        && newIslands[0].shop.rods.includes('shonyu')
        && newIslands[5].shop.rods.includes('tenku')
        && newIslands[5].shop.boats.includes('tenkuboat'));
    }
    const subW = subscribe(wp, WALLET_BASE);
    await subW.waitFor((e) => e.event === 'snapshot');
    // 権限なし（一般セッションのみ・秘密なし）は追加拒否
    const addDenied = await wFetch('/api/admin/world/islands', {
      method: 'POST',
      body: JSON.stringify({ island: { id: 'testisle', name: 'テスト島', ox: 0, oz: -300, fish: [{ name: 'テスト魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }] } }),
    });
    check('権限なしの島追加は403', addDenied.status === 403, JSON.stringify(addDenied));
    // 座標が既存島と重なる定義は400
    const addOverlap = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({ island: { id: 'overlap', name: '重なり島', ox: 5, oz: 5, fish: [{ name: '重なり魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }] } }),
    });
    check('既存島と重なる島追加は400', addOverlap.status === 400);
    const addBadShop = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({ island: { id: 'badshop', name: '不正島', ox: 0, oz: -300, shop: { rods: ['nope'] }, fish: [{ name: '不正魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }] } }),
    });
    check('不明な商品IDの品揃え指定は400', addBadShop.status === 400);
    // 共有秘密で島を追加するとSSEで全員へ配信される（品揃え指定つき）
    const addIsland = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        island: {
          id: 'testisle', name: 'テスト島', icon: '🧪', ox: 0, oz: -300,
          requiredLevel: 1, merchant: '商人テスト', desc: 'リアルタイム追加テスト',
          shop: { rods: ['volcano'], baits: ['lavaworm'], boats: ['lavajet'] },
          fish: [{ name: 'テスト魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア', color: '#55d6f5', model: 'fish' }],
        },
      }),
    });
    const addIslandBody = await addIsland.json().catch(() => ({}));
    const worldEv = await subW.waitFor(
      (e) => e.event === 'world' && e.data.islands.some((i) => i.id === 'testisle'),
    ).catch(() => null);
    check('島のリアルタイム追加がSSE配信される',
      addIsland.status === 200 && addIslandBody.ok === true && !!worldEv
      && worldEv.data.changed && worldEv.data.changed.type === 'island-added'
      && worldEv.data.islands.find((i) => i.id === 'testisle').shop.rods.join() === 'volcano',
      JSON.stringify({ status: addIsland.status, ev: worldEv && worldEv.data.changed }));
    // 追加島へ航海して釣れる（魚プールは追加魚のみ）
    for (let i = 0; i < 120 && Math.hypot(40.5 - wPos.x, 4.5 - wPos.z) > 0.15; i++) {
      const dx = 40.5 - wPos.x, dz = 4.5 - wPos.z;
      const d = Math.hypot(dx, dz);
      const step = Math.min(1.7, d);
      const mv = await wAct('move', {
        x: wPos.x + dx / d * step, z: wPos.z + dz / d * step, rotY: 0, moving: true,
      });
      wPos = { x: mv.data.x, z: mv.data.z };
      await sleep(80);
    }
    const sailTest = await sailRoute(wAct, 0, -300, [{ x: 130, z: -20 }, { x: 130, z: -307.5 }]);
    check('追加島へ船を操縦して到着・下船できる',
      sailTest.launch.data.ok === true && sailTest.leave && sailTest.leave.data.ok === true
      && sailTest.leave.data.island === 'testisle' && sailTest.pos.z < -260,
      JSON.stringify(sailTest));
    if (sailTest.pos) wPos = sailTest.pos;
    const castTest = await wAct('cast', { rodId: 'wood', power: 50, rotY: 0 });
    await sleep((castTest.data.biteInMs || 400) + 60);
    const hookTest = await wAct('hook');
    await sleep((hookTest.data.minReelMs || 1500) + 100);
    const reelTest = await wAct('reel_result', { success: true });
    check('追加島で追加魚が釣れる',
      castTest.data.island === 'testisle' && reelTest.data.caught === true
      && reelTest.data.fish.name === 'テスト魚',
      JSON.stringify(reelTest.data));
    // 管理者セッションでも魚を追加できる／重複名は409
    const adminPayload = Buffer.from(JSON.stringify({
      id: '1113729501692698644', name: '管理者', exp: Date.now() + 60000,
    })).toString('base64url');
    const adminSig = crypto.createHmac('sha256', 'test-session-secret')
      .update(adminPayload).digest().toString('base64url');
    const adminHeaders = {
      'Content-Type': 'application/json',
      Cookie: `fishing_session=${adminPayload}.${adminSig}`,
    };
    const addFish = await fetch(WALLET_BASE + '/api/admin/world/fish', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        islandId: 'home',
        fish: { name: 'テスト魚2', value: 33, weight: 5, minCm: 10, maxCm: 25, rarity: 'アンコモン', color: '#8ce99a', model: 'flat' },
      }),
    });
    const worldFishEv = await subW.waitFor(
      (e) => e.event === 'world' && e.data.changed && e.data.changed.type === 'fish-added',
    ).catch(() => null);
    const worldAfterFish = await (await fetch(WALLET_BASE + '/api/world')).json();
    check('管理者セッションで魚追加＋SSE配信＋定義反映',
      addFish.status === 200 && !!worldFishEv
      && worldAfterFish.islands.find((i) => i.id === 'home')
        .fish.some((f) => f.name === 'テスト魚2'),
      JSON.stringify({ status: addFish.status }));
    const addFishDup = await fetch(WALLET_BASE + '/api/admin/world/fish', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        islandId: 'home',
        fish: { name: 'テスト魚2', value: 33, weight: 5, minCm: 10, maxCm: 25, rarity: 'アンコモン' },
      }),
    });
    check('魚名の重複追加は409', addFishDup.status === 409);
    const delBuiltin = await fetch(WALLET_BASE + '/api/admin/world/islands/home', {
      method: 'DELETE', headers: adminHeaders,
    });
    check('組み込み島の削除は403', delBuiltin.status === 403);
    // 追加魚・追加島の削除もSSE配信される
    const delFish = await fetch(WALLET_BASE + '/api/admin/world/fish', {
      method: 'DELETE', headers: adminHeaders,
      body: JSON.stringify({ islandId: 'home', name: 'テスト魚2' }),
    });
    const delIsland = await fetch(WALLET_BASE + '/api/admin/world/islands/testisle', {
      method: 'DELETE', headers: adminHeaders,
    });
    const worldDelEv = await subW.waitFor(
      (e) => e.event === 'world' && e.data.changed && e.data.changed.type === 'island-removed'
        && !e.data.islands.some((i) => i.id === 'testisle'),
    ).catch(() => null);
    const worldFinal = await (await fetch(WALLET_BASE + '/api/world')).json();
    check('追加魚・追加島の削除がSSE配信され定義から消える',
      delFish.status === 200 && delIsland.status === 200 && !!worldDelEv
      && worldFinal.islands.length === 16
      && !worldFinal.islands.find((i) => i.id === 'home')
        .fish.some((f) => f.name === 'テスト魚2'),
      JSON.stringify({ delFish: delFish.status, delIsland: delIsland.status }));

    // ---- 管理画面（/admin） ----
    const adminPage = await fetch(WALLET_BASE + '/admin');
    const adminPageText = await adminPage.text();
    check('管理画面ページが配信される',
      adminPage.status === 200
      && (adminPage.headers.get('content-type') || '').includes('text/html')
      && adminPageText.includes('よりみち釣り 管理画面')
      && adminPageText.includes('/api/admin/world/state')
      && adminPageText.includes('Hierarchy')
      && adminPageText.includes('Inspector')
      && adminPageText.includes('Console'));
    const adminStateNoAuth = await fetch(WALLET_BASE + '/api/admin/world/state');
    check('未ログインの管理画面state取得は403', adminStateNoAuth.status === 403);
    const adminStateNonAdmin = await wFetch('/api/admin/world/state');
    check('管理者以外の管理画面state取得は403', adminStateNonAdmin.status === 403);
    const adminStateRes = await fetch(WALLET_BASE + '/api/admin/world/state',
      { headers: adminHeaders });
    const adminState = await adminStateRes.json().catch(() => ({}));
    check('管理者は管理画面stateを取得できる',
      adminStateRes.status === 200 && adminState.ok === true
      && adminState.me && adminState.me.id === '1113729501692698644'
      && adminState.builtinIds.includes('home')
      && adminState.islands.length === 16
      && Array.isArray(adminState.customIslands)
      && adminState.catalog.rods.some((r) => r.id === 'volcano')
      && adminState.rarities.includes('シークレット')
      && adminState.fishModels.includes('bear')
      && adminState.defaultPondFish.length >= 1
      && adminState.limits.maxIslands === 26,
      JSON.stringify({ status: adminStateRes.status }));
    // 管理画面と同じ形のペイロードで島を作成→編集→削除できる
    const adminIsleDef = {
      id: 'adminisle', name: '管理画面島', icon: '🛠', ox: 0, oz: -300,
      requiredLevel: 4, merchant: '商人かんり', desc: '管理画面テスト',
      shop: { rods: ['carbon'], baits: ['ami'], boats: ['motor'] },
      theme: { grass: '#55aa66', sand: '#e8d9a0', rock: '#9aa5ad' },
      fish: [{ name: '管理画面魚', value: 80, weight: 10, minCm: 15, maxCm: 35, rarity: 'レア', color: '#55d6f5', model: 'fish' }],
      pondFish: [{ name: '管理画面池魚', value: 60, weight: 8, minCm: 10, maxCm: 25, rarity: 'レア', color: '#8ce99a', model: 'fish' }],
    };
    const adminCreate = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ island: adminIsleDef }),
    });
    const adminState2 = await (await fetch(WALLET_BASE + '/api/admin/world/state',
      { headers: adminHeaders })).json();
    check('管理画面ペイロードで島を作成できstateに生定義が載る',
      adminCreate.status === 200
      && adminState2.customIslands.some((i) => i.id === 'adminisle'
        && i.pondFish && i.pondFish[0].name === '管理画面池魚')
      && adminState2.islands.some((i) => i.id === 'adminisle'),
      JSON.stringify({ status: adminCreate.status }));
    // ため池の魚名が既存と重複する定義は409
    const adminDupPond = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        island: {
          ...adminIsleDef, id: 'adminisle2', ox: -450, oz: -300,
          fish: [{ name: '管理画面魚2', value: 10, weight: 10, minCm: 10, maxCm: 20, rarity: 'コモン' }],
          pondFish: [{ name: '錦鯉', value: 10, weight: 10, minCm: 10, maxCm: 20, rarity: 'コモン' }],
        },
      }),
    });
    check('ため池の魚名が既存と重複する島定義は409', adminDupPond.status === 409);
    // APIで後付けした魚を取り込んで編集保存しても二重にならない
    const adminAddFish = await fetch(WALLET_BASE + '/api/admin/world/fish', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        islandId: 'adminisle',
        fish: { name: '管理画面追加魚', value: 90, weight: 5, minCm: 20, maxCm: 40, rarity: 'エピック' },
      }),
    });
    const adminUpdate = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({
        island: {
          ...adminIsleDef, name: '管理画面島・改',
          fish: adminIsleDef.fish.concat([{
            name: '管理画面追加魚', value: 90, weight: 5, minCm: 20, maxCm: 40, rarity: 'エピック',
          }]),
        },
      }),
    });
    const worldAdmin = await (await fetch(WALLET_BASE + '/api/world')).json();
    const adminIsleWorld = worldAdmin.islands.find((i) => i.id === 'adminisle');
    check('追加島の編集保存が反映され後付け魚が二重にならない',
      adminAddFish.status === 200 && adminUpdate.status === 200
      && adminIsleWorld && adminIsleWorld.name === '管理画面島・改'
      && adminIsleWorld.fish.filter((f) => f.name === '管理画面追加魚').length === 1,
      JSON.stringify({ add: adminAddFish.status, update: adminUpdate.status }));
    const adminDelete = await fetch(WALLET_BASE + '/api/admin/world/islands/adminisle',
      { method: 'DELETE', headers: adminHeaders });
    const worldAdminFinal = await (await fetch(WALLET_BASE + '/api/world')).json();
    check('管理画面で作った島を削除できる',
      adminDelete.status === 200 && worldAdminFinal.islands.length === 16);
    subW.close();

    // ---- ゲーム内管理者パネル（魚付与・次回釣果固定・レベル・コイン） ----
    const aFetch = async (pathname, opts = {}) => {
      const res = await fetch(WALLET_BASE + pathname, {
        ...opts,
        headers: { 'Content-Type': 'application/json', ...adminHeaders, ...(opts.headers || {}) },
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const panelNonAdmin = await wFetch('/api/admin/panel/grant-fish', {
      method: 'POST', body: JSON.stringify({ name: 'アジ' }),
    });
    const panelGuest = await fetch(WALLET_BASE + '/api/admin/panel/level', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 99 }),
    });
    const panelSecretOnly = await fetch(WALLET_BASE + '/api/admin/panel/coins', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({ delta: 1000 }),
    });
    check('管理者パネルは管理者以外・未ログイン・共有秘密だけでは使えない',
      panelNonAdmin.status === 403 && panelGuest.status === 403 && panelSecretOnly.status === 403,
      JSON.stringify([panelNonAdmin.status, panelGuest.status, panelSecretOnly.status]));
    const aJoin = await aFetch('/api/join', { method: 'POST', body: JSON.stringify({}) });
    const ap = aJoin.data;
    check('管理者は入室応答で isAdmin が立つ', ap.isAdmin === true);
    const aAct = async (type, extra = {}) => {
      const res = await fetch(WALLET_BASE + '/api/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: ap.playerId, token: ap.token, type, ...extra }),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    // 管理者パネル〜第4段階の間、財布テスト側プレイヤーが無応答掃除
    // （SSEなし10秒）で消えないようheartbeatを送り続ける
    // （後続の石譲渡・再入室テストが使うため。第4段階の終わりで止める）
    const stage4KeepAlive = setInterval(() => {
      wAct('heartbeat').catch(() => {});
    }, 3000);
    const grant = await aFetch('/api/admin/panel/grant-fish', {
      method: 'POST',
      body: JSON.stringify({ name: '伝説のクマ魚', variant: '虹色', size: 50, count: 2 }),
    });
    check('管理者パネルで好きな魚（変異・サイズ指定）をバッグに入れられる',
      grant.status === 200 && grant.data.grantedCount === 2
      && grant.data.granted[0].name === '伝説のクマ魚'
      && grant.data.granted[0].variant === '虹色'
      && grant.data.granted[0].price === 35000 // 固定サイズ魚はsizeFactor0.7（通常抽選と同一計算）
      && grant.data.bag.length === 2,
      JSON.stringify(grant.data && grant.data.granted));
    const grantSell = await aFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ fishIds: grant.data.granted.map((f) => f.bagId), txId: 'test-admin-grant-sell' }),
    });
    check('付与した魚はサーバー記録つきでそのまま売れる',
      grantSell.status === 200 && grantSell.data.soldTotal === 70000
      && grantSell.data.balance === 70000 && grantSell.data.bag.length === 0,
      JSON.stringify(grantSell.data));
    const grantBad = await aFetch('/api/admin/panel/grant-fish', {
      method: 'POST', body: JSON.stringify({ name: '存在しない魚' }),
    });
    check('存在しない魚の付与は400で拒否される', grantBad.status === 400);
    const coinGrant = await aFetch('/api/admin/panel/coins', {
      method: 'POST', body: JSON.stringify({ delta: 10000, txId: 'test-admin-coins' }),
    });
    const coinDup = await aFetch('/api/admin/panel/coins', {
      method: 'POST', body: JSON.stringify({ delta: 10000, txId: 'test-admin-coins' }),
    });
    const coinMinus = await aFetch('/api/admin/panel/coins', {
      method: 'POST', body: JSON.stringify({ delta: -999999 }),
    });
    check('コイン付与は台帳経由で残高に反映され、二重適用・残高超えの減算は防げる',
      coinGrant.status === 200 && coinGrant.data.balance === 80000
      && coinDup.data.balance === 80000 && coinMinus.status === 400,
      JSON.stringify([coinGrant.data, coinMinus.data]));
    const stonesNonAdmin = await wFetch('/api/admin/panel/stones', {
      method: 'POST', body: JSON.stringify({ count: 10 }),
    });
    const stonesGrant = await aFetch('/api/admin/panel/stones', {
      method: 'POST', body: JSON.stringify({ count: 10 }),
    });
    const stonesBad = await aFetch('/api/admin/panel/stones', {
      method: 'POST', body: JSON.stringify({ count: 0 }),
    });
    check('エンチャント石付与は管理者のみ・個数検証つきで使える',
      stonesNonAdmin.status === 403
      && stonesGrant.status === 200 && stonesGrant.data.granted === 10
      && stonesBad.status === 400,
      JSON.stringify([stonesNonAdmin.status, stonesGrant.data, stonesBad.status]));
    const levelSet = await aFetch('/api/admin/panel/level', {
      method: 'POST', body: JSON.stringify({ level: 12, xp: 999999 }),
    });
    const panelState = await aFetch('/api/admin/panel/state');
    check('レベル・XPを設定でき（XPは上限に丸められ）入室中プレイヤーへ即反映される',
      levelSet.status === 200 && levelSet.data.level === 12
      && levelSet.data.xp === levelSet.data.xpNeed - 1
      && panelState.data.level === 12,
      JSON.stringify([levelSet.data, panelState.data]));
    await aFetch('/api/admin/panel/level', {
      method: 'POST', body: JSON.stringify({ level: 1, xp: 0 }),
    });
    const nextSet = await aFetch('/api/admin/panel/next-fish', {
      method: 'POST',
      body: JSON.stringify({ name: 'アジ', variant: '虹色', size: 30 }),
    });
    let aPos = { x: ap.x, z: ap.z };
    for (let i = 0; i < 160 && Math.hypot(0 - aPos.x, 0 - aPos.z) > 0.15; i++) {
      const dx = 0 - aPos.x, dz = 0 - aPos.z; // 桟橋北端
      const d = Math.hypot(dx, dz);
      const step = Math.min(1.7, d);
      const mv = await aAct('move', {
        x: aPos.x + dx / d * step, z: aPos.z + dz / d * step, rotY: 0, moving: true,
      });
      aPos = { x: mv.data.x, z: mv.data.z };
      await sleep(80);
    }
    const aCast = await aAct('cast', { rodId: 'wood', baitId: null, power: 50 });
    await sleep((aCast.data.biteInMs || 0) + 60);
    const aHook = await aAct('hook');
    await sleep((aHook.data.minReelMs || 0) + 120);
    const aReel = await aAct('reel_result', { success: true });
    const panelState2 = await aFetch('/api/admin/panel/state');
    check('次に釣れる魚を固定すると実際にその魚が釣れ、固定は1回で解除される',
      nextSet.status === 200 && aCast.status === 200
      && aReel.data.fish && aReel.data.fish.name === 'アジ'
      && aReel.data.fish.variant === '虹色' && aReel.data.fish.price === 320
      && panelState2.data.pendingNextFish === null,
      JSON.stringify([aCast.data, aReel.data]));

    // ---- 進捗マックスで釣れない不具合の回帰テスト ----
    // 高額魚は最低リール時間が「進捗35→100を+24/秒で埋める最短時間
    // （約2.7秒）」より長く、満タン近くに張り付いて釣れなかった。
    // 最低時間は満タン最短時間を上限とし、満タン時点で必ず釣れる。
    await aFetch('/api/admin/panel/next-fish', {
      method: 'POST',
      body: JSON.stringify({ name: '竜クマ魚', variant: '虹色', size: 50 }),
    });
    const maxCast = await aAct('cast', { rodId: 'admin', baitId: null, power: 50 });
    await sleep((maxCast.data.biteInMs || 0) + 60);
    const maxHook = await aAct('hook');
    const maxTooFast = await aAct('reel_result', { success: true });
    await sleep(2850); // 進捗35→100を重なり続けた場合の満タン時刻（約2.71秒）直後
    const maxReel = await aAct('reel_result', { success: true });
    check('高額魚でも進捗マックス時点で釣れる（最低時間が満タン最短時間以下）',
      maxHook.data.hooked === true && maxHook.data.minReelMs <= 2709
      && maxTooFast.status === 400
      && maxReel.data.caught === true && maxReel.data.fish.name === '竜クマ魚',
      JSON.stringify([maxHook.data, maxTooFast.status, maxReel.data]).slice(0, 300));

    // ---- オート釣り付与（運営付与制） ----
    const autoNonAdmin = await wFetch('/api/admin/panel/auto-grant', {
      method: 'POST', body: JSON.stringify({ playerId: ap.playerId, granted: true }),
    });
    check('オート釣り付与は管理者以外403', autoNonAdmin.status === 403);
    const autoCastDenied = await aAct('cast', {
      rodId: 'wood', baitId: null, power: 50, auto: true,
    });
    check('付与なしのオートキャストは403で拒否される',
      autoCastDenied.status === 403, JSON.stringify(autoCastDenied));
    const autoGrantSelf = await aFetch('/api/admin/panel/auto-grant', {
      method: 'POST', body: JSON.stringify({ playerId: ap.playerId, granted: true }),
    });
    const autoState = await aFetch('/api/admin/panel/state');
    check('管理者は自分にオート釣りを付与でき、stateの一覧に載る',
      autoGrantSelf.status === 200
      && autoGrantSelf.data.players.some((pl) => pl.playerId === ap.playerId
        && pl.autoGranted === true && pl.isSelf === true)
      && autoState.data.players.some((pl) => pl.playerId === ap.playerId
        && pl.autoGranted === true),
      JSON.stringify(autoGrantSelf.data));
    const autoCast = await aAct('cast', {
      rodId: 'wood', baitId: null, power: 55, auto: true,
    });
    check('付与後はオートキャストが通る（応答にauto:true）',
      autoCast.status === 200 && autoCast.data.ok === true
      && autoCast.data.auto === true, JSON.stringify(autoCast.data));
    await sleep((autoCast.data.biteInMs || 0) + 60);
    const autoHook = await aAct('hook');
    await sleep((autoHook.data.minReelMs || 0) + 120);
    const autoReel = await aAct('reel_result', { success: true });
    check('オートキャストでも通常通り釣り上げられる',
      autoReel.data.ok === true && !!autoReel.data.fish,
      JSON.stringify(autoReel.data));
    const autoRevoke = await aFetch('/api/admin/panel/auto-grant', {
      method: 'POST', body: JSON.stringify({ playerId: ap.playerId, granted: false }),
    });
    const autoCastAfterRevoke = await aAct('cast', {
      rodId: 'wood', baitId: null, power: 55, auto: true,
    });
    check('剥奪後はオートキャストが再び403になる',
      autoRevoke.status === 200 && autoCastAfterRevoke.status === 403,
      JSON.stringify([autoRevoke.data, autoCastAfterRevoke.status]));

    // ---- 観戦スペース専用管理API（専用キー認証） ----
    {
      const sFetch = async (pathname, opts = {}) => {
        const res = await fetch(WALLET_BASE + pathname, {
          ...opts,
          headers: {
            'Content-Type': 'application/json',
            'x-space-admin-key': 'test-space-admin-key',
            ...(opts.headers || {}),
          },
        });
        return { status: res.status, data: await res.json().catch(() => null) };
      };
      const spaceNoKey = await fetch(WALLET_BASE + '/api/admin/space/state');
      const spaceBadKey = await sFetch('/api/admin/space/state', {
        headers: { 'x-space-admin-key': 'wrong-key' },
      });
      check('スペース管理APIはキーなし・誤キーで403',
        spaceNoKey.status === 403 && spaceBadKey.status === 403,
        JSON.stringify([spaceNoKey.status, spaceBadKey.status]));
      const spaceState = await sFetch('/api/admin/space/state');
      check('スペース管理state（プレイヤー・魚カタログ・変異・イベント欄）',
        spaceState.status === 200 && spaceState.data.ok === true
        && spaceState.data.players.some((pl) => pl.playerId === ap.playerId
          && pl.autoGranted === false && !('discordId' in pl))
        && spaceState.data.fish.length > 100
        && spaceState.data.fish.some((f) => f.name === 'アジ' && f.island === 'home'
          && f.rarity && f.water === 'sea')
        && spaceState.data.variants.includes('虹色')
        && 'giantEvent' in spaceState.data,
        JSON.stringify(spaceState.data).slice(0, 300));
      const spaceAuto = await sFetch('/api/admin/space/auto-grant', {
        method: 'POST', body: JSON.stringify({ playerId: ap.playerId, granted: true }),
      });
      const spaceAutoState = await sFetch('/api/admin/space/state');
      const spaceAutoRevoke = await sFetch('/api/admin/space/auto-grant', {
        method: 'POST', body: JSON.stringify({ playerId: ap.playerId, granted: false }),
      });
      check('スペース管理でauto釣りを付与・取り消しできる',
        spaceAuto.status === 200 && spaceAuto.data.granted === true
        && spaceAutoState.data.players.some((pl) => pl.playerId === ap.playerId
          && pl.autoGranted === true)
        && spaceAutoRevoke.status === 200
        && spaceAutoRevoke.data.players.some((pl) => pl.playerId === ap.playerId
          && pl.autoGranted === false),
        JSON.stringify([spaceAuto.data, spaceAutoRevoke.data]).slice(0, 300));
      const spaceUnlocks = await sFetch(
        '/api/admin/space/unlocks?discordId=1113729501692698644&level=41');
      const spaceUnlocksBad = await sFetch('/api/admin/space/unlocks');
      check('スペース管理で解放状態を診断できる（統計・天空島の条件進捗）',
        spaceUnlocks.status === 200 && spaceUnlocks.data.ok === true
        && spaceUnlocks.data.level === 41
        && Number.isFinite(spaceUnlocks.data.unlocks.stats.totalCatches)
        && Number.isFinite(spaceUnlocks.data.unlocks.stats.dexSpecies)
        && Number.isFinite(spaceUnlocks.data.unlocks.stats.mutantCatches)
        && spaceUnlocks.data.unlocks.islands.tenku.conditions.length === 4
        && spaceUnlocks.data.unlocks.islands.tenku.conditions
          .find((c) => c.type === 'totalCatches').need === 1200
        && spaceUnlocksBad.status === 400,
        JSON.stringify(spaceUnlocks.data).slice(0, 300));
      const spaceFish = await sFetch('/api/admin/space/grant-item', {
        method: 'POST',
        body: JSON.stringify({
          playerId: ap.playerId, kind: 'fish', name: 'タイ', variant: '黄金', count: 2,
        }),
      });
      const spaceBackpack = await sFetch(
        `/api/admin/space/backpack?playerId=${ap.playerId}`);
      check('スペース管理で魚を付与でき、バックパックの中身が見える',
        spaceFish.status === 200 && spaceFish.data.grantedCount === 2
        && spaceBackpack.status === 200
        && spaceBackpack.data.bag.filter((f) => f.name === 'タイ'
          && f.variant === '黄金').length === 2
        && spaceBackpack.data.bagMax === 40,
        JSON.stringify([spaceFish.data, spaceBackpack.data]).slice(0, 300));
      const spaceCoins = await sFetch('/api/admin/space/grant-item', {
        method: 'POST',
        body: JSON.stringify({
          playerId: ap.playerId, kind: 'coins', delta: 5000, txId: 'test-space-coins',
        }),
      });
      const spaceCoinsDup = await sFetch('/api/admin/space/grant-item', {
        method: 'POST',
        body: JSON.stringify({
          playerId: ap.playerId, kind: 'coins', delta: 5000, txId: 'test-space-coins',
        }),
      });
      const spaceCoinsBad = await sFetch('/api/admin/space/grant-item', {
        method: 'POST',
        body: JSON.stringify({ playerId: ap.playerId, kind: 'coins', delta: -99999999 }),
      });
      check('スペース管理でコイン付与でき、二重適用・不正金額は防げる',
        spaceCoins.status === 200 && spaceCoins.data.delta === 5000
        && spaceCoinsDup.data.balance === spaceCoins.data.balance
        && spaceCoinsBad.status === 400,
        JSON.stringify([spaceCoins.data, spaceCoinsBad.data]).slice(0, 300));
      const spaceEventStart = await sFetch('/api/admin/space/giant-event', {
        method: 'POST', body: JSON.stringify({ action: 'start' }),
      });
      const spaceEventDup = await sFetch('/api/admin/space/giant-event', {
        method: 'POST', body: JSON.stringify({ action: 'start' }),
      });
      const spaceEventEnd = await sFetch('/api/admin/space/giant-event', {
        method: 'POST', body: JSON.stringify({ action: 'end' }),
      });
      const spaceEventEndDup = await sFetch('/api/admin/space/giant-event', {
        method: 'POST', body: JSON.stringify({ action: 'end' }),
      });
      check('スペース管理で巨大魚イベントを開始・終了でき、競合は409',
        spaceEventStart.status === 200 && !!spaceEventStart.data.giantEvent
        && spaceEventDup.status === 409
        && spaceEventEnd.status === 200 && spaceEventEnd.data.giantEvent === null
        && spaceEventEndDup.status === 409,
        JSON.stringify([spaceEventStart.status, spaceEventDup.status,
          spaceEventEnd.status, spaceEventEndDup.status]));
    }

    // ---- 第4段階: 魚影・潮・実績/図鑑報酬・注文・コンボ・熟練度・週間 ----
    const world4 = await (await fetch(WALLET_BASE + '/api/world')).json();
    check('worldに潮と全島分の魚影ポイントが入る',
      world4.tide && ['high', 'ebb', 'low', 'flood'].includes(world4.tide.id)
      && world4.shadow && world4.shadow.luck === 15
      && world4.shadow.lure === 10 && world4.shadow.radius === 4.5
      && world4.shadow.spots.length === 16
      && world4.shadow.spots.every((s) => ['sea', 'pond'].includes(s.kind)),
      JSON.stringify({ tide: world4.tide, shadow: world4.shadow && world4.shadow.spots.length }));
    const page4 = await (await fetch(WALLET_BASE + '/')).text();
    check('クライアントに魚影・潮・実績・注文・熟練度・週間ランキングUIがある',
      ['bookrewards', 'renderBookRewards', 'renderOrdersInto',
        'rodMasteryText', 'buildShadowSpots', 'shadowSpotAt', 'tideAt',
        '魚影ポイント', '注文掲示板', '週間ランキング', '竿の熟練度']
        .every((s) => page4.includes(s)));
    // クライアントの魚影計算がサーバーと一致する（通信なし描画の前提）
    const candMatch = page4.match(
      /const SHADOW_CANDIDATES = (\[[\s\S]*?\n\]);/);
    const fnMatch = page4.match(
      /function shadowSpotAt\(island, now = Date\.now\(\)\) \{[\s\S]*?\n\}/);
    let clientSpot = null;
    if (candMatch && fnMatch) {
      const makeSpot = new Function(
        'SHADOW_SLOT_MS', 'SHADOW_RADIUS', 'SHADOW_CANDIDATES', 'LAYOUT_K',
        `${fnMatch[0]}; return shadowSpotAt;`);
      const spotFn = makeSpot(4 * 60 * 1000, 4.5,
        eval(candMatch[1]), 1);
      const homeSpot = world4.shadow.spots.find((s) => s.islandId === 'home');
      clientSpot = spotFn(world4.islands.find((i) => i.id === 'home'),
        homeSpot.endsAt - 1);
      check('クライアントとサーバーの魚影位置計算が一致する',
        clientSpot.x === homeSpot.x && clientSpot.z === homeSpot.z
        && clientSpot.kind === homeSpot.kind,
        JSON.stringify({ clientSpot, homeSpot }));
    } else {
      check('クライアントとサーバーの魚影位置計算が一致する', false,
        '関数を抽出できない');
    }
    const progressGuest = await fetch(WALLET_BASE + '/api/progress');
    check('未ログインの進捗取得は401', progressGuest.status === 401);
    const prog1 = await aFetch('/api/progress?ranking=1');
    check('進捗APIに報酬・注文3件・熟練度・週間・ランキングが入る',
      prog1.status === 200 && prog1.data.rewards.length >= 40
      && prog1.data.orders.length === 3
      && new Set(prog1.data.orders.map((o) => o.fishName)).size === 3
      && prog1.data.rodMastery.wood
      && prog1.data.weekly && prog1.data.ranking
      && prog1.data.ranking.participants >= 1
      && prog1.data.ranking.catches.length >= 1,
      JSON.stringify(prog1.data).slice(0, 300));
    check('週間・熟練度はオート釣りを数えない（手動2匹・木竿1匹）',
      prog1.data.weekly.catches === 2
      && prog1.data.rodMastery.wood.count === 1,
      JSON.stringify({ weekly: prog1.data.weekly,
        wood: prog1.data.rodMastery.wood }));
    const claimLocked = await aFetch('/api/progress/claim', {
      method: 'POST', body: JSON.stringify({ rewardId: 'ach:totalCatches:3000' }),
    });
    const claimUnknown = await aFetch('/api/progress/claim', {
      method: 'POST', body: JSON.stringify({ rewardId: 'ach:nope:1' }),
    });
    check('未達成報酬は409・存在しない報酬は404',
      claimLocked.status === 409 && claimUnknown.status === 404,
      JSON.stringify([claimLocked.status, claimUnknown.status]));
    // コンボ: 手動で3連続（オートでリセット済みなので1→2→3）
    const comboFish = [];
    let comboCast = null;
    for (let i = 0; i < 3; i++) {
      await aFetch('/api/admin/panel/next-fish', {
        method: 'POST',
        body: JSON.stringify({ name: 'アジ', variant: 'なし', size: 25 }),
      });
      comboCast = await aAct('cast', { rodId: 'wood', baitId: null, power: 50 });
      await sleep((comboCast.data.biteInMs || 0) + 60);
      const hook4 = await aAct('hook');
      await sleep((hook4.data.minReelMs || 0) + 120);
      const reel4 = await aAct('reel_result', { success: true });
      comboFish.push(reel4.data.fish);
    }
    check('キャスト応答に潮・魚影・熟練度が入る',
      comboCast.data.ok === true
      && ['high', 'ebb', 'low', 'flood', null].includes(comboCast.data.tide)
      && typeof comboCast.data.shadow === 'boolean'
      && comboCast.data.mastery && comboCast.data.mastery.level === 0,
      JSON.stringify(comboCast.data));
    check('手動連続釣りでコンボが増え3連続からXPボーナスが付く',
      comboFish.map((f) => f && f.combo).join(',') === '1,2,3'
      && comboFish[2].comboXpBonus > 0
      && comboFish[2].mastery && comboFish[2].mastery.count === 4,
      JSON.stringify(comboFish));
    const prog2 = await aFetch('/api/progress?ranking=1');
    check('釣果後に週間匹数・竿熟練度カウント・ランキングへ反映される',
      prog2.data.weekly.catches === 5
      && prog2.data.rodMastery.wood.count === 4
      && prog2.data.ranking.catches.some(
        (e) => e.name === '管理者' && e.catches === 5),
      JSON.stringify({ weekly: prog2.data.weekly,
        ranking: prog2.data.ranking.catches }));
    // 実績報酬の受取と二重受取防止（変異魚1匹は達成済み）
    const mutantAch = prog2.data.rewards.find((r) => r.id === 'ach:mutantCatches:1');
    const claim1 = await aFetch('/api/progress/claim', {
      method: 'POST', body: JSON.stringify({ rewardId: 'ach:mutantCatches:1' }),
    });
    const claim2 = await aFetch('/api/progress/claim', {
      method: 'POST', body: JSON.stringify({ rewardId: 'ach:mutantCatches:1' }),
    });
    const walletAfterClaim = await aFetch('/api/wallet');
    check('達成済み実績報酬を受け取れ、二重受取では残高が増えない',
      mutantAch && mutantAch.done === true && mutantAch.claimed === false
      && claim1.status === 200 && claim1.data.rewardCoins === mutantAch.coins
      && claim2.status === 200 && claim2.data.duplicate === true
      && walletAfterClaim.data.balance === claim1.data.balance,
      JSON.stringify([mutantAch, claim1.data && claim1.data.rewardCoins,
        claim2.status]));
    // 注文掲示板: バッグを空にしてから納品を検証
    await aFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ all: true, txId: 'test-stage4-sell-all' }),
    });
    const prog3 = await aFetch('/api/progress');
    const order0 = prog3.data.orders[0];
    const order1 = prog3.data.orders[1];
    const deliverNoFish = await aFetch('/api/orders/deliver', {
      method: 'POST', body: JSON.stringify({ orderId: order0.id }),
    });
    check('対象魚を持っていない注文納品は409',
      deliverNoFish.status === 409, JSON.stringify(deliverNoFish.data));
    const grantOrder = await aFetch('/api/admin/panel/grant-fish', {
      method: 'POST',
      body: JSON.stringify({ name: order0.fishName, variant: 'なし', count: 1 }),
    });
    const orderFish = grantOrder.data.granted[0];
    const deliver1 = await aFetch('/api/orders/deliver', {
      method: 'POST', body: JSON.stringify({ orderId: order0.id }),
    });
    const deliver2 = await aFetch('/api/orders/deliver', {
      method: 'POST', body: JSON.stringify({ orderId: order0.id }),
    });
    const walletAfterOrder = await aFetch('/api/wallet');
    check('注文納品で売却額以上の報酬が入り魚が消え、二重納品は不可',
      deliver1.status === 200
      && deliver1.data.rewardCoins >= orderFish.price
      && deliver1.data.rewardCoins
        <= Math.max(orderFish.price, Math.round(order0.value * 2.2) + 200)
      && !deliver1.data.bag.some((f) => f.id === orderFish.bagId)
      && deliver2.status === 200 && deliver2.data.duplicate === true
      && walletAfterOrder.data.balance === deliver1.data.balance,
      JSON.stringify([order0, orderFish, deliver1.data
        && deliver1.data.rewardCoins, deliver2.status]));
    // 保存ロック中の対象魚だけでは納品できない
    const grantOrder1 = await aFetch('/api/admin/panel/grant-fish', {
      method: 'POST',
      body: JSON.stringify({ name: order1.fishName, variant: 'なし', count: 1 }),
    });
    const lockedOrderFish = grantOrder1.data.granted[0];
    await aFetch('/api/wallet/lock', {
      method: 'POST',
      body: JSON.stringify({ fishId: lockedOrderFish.bagId, locked: true }),
    });
    const deliverLocked = await aFetch('/api/orders/deliver', {
      method: 'POST', body: JSON.stringify({ orderId: order1.id }),
    });
    check('保存中の対象魚だけでは注文納品できない',
      deliverLocked.status === 409, JSON.stringify(deliverLocked.data));
    await aFetch('/api/wallet/sell', {
      method: 'POST',
      body: JSON.stringify({ all: true, txId: 'test-stage4-cleanup' }),
    });
    clearInterval(stage4KeepAlive);

    // ---- エンチャント石の手持ち・譲渡 ----
    const saveStones = (fetchFn, stones) => fetchFn('/api/save', {
      method: 'PUT', body: JSON.stringify({ stones, level: 1, xp: 0 }),
    });
    await saveStones(aFetch, 2);
    await saveStones(wFetch, 0);
    // wpをapの近く（桟橋）へ寄せる
    for (let i = 0; i < 200 && Math.hypot(wPos.x - 1.5, wPos.z - 3) > 0.3; i++) {
      const dx = 1.5 - wPos.x, dz = 3 - wPos.z;
      const d = Math.hypot(dx, dz);
      const step = Math.min(1.7, d);
      const side = i % 3 === 2 ? 0.9 : 0;
      const mv = await wAct('move', {
        x: wPos.x + dx / d * step - dz / d * side,
        z: wPos.z + dz / d * step + dx / d * side,
        rotY: 0, moving: true,
      });
      if (mv.data && Number.isFinite(mv.data.x)) wPos = { x: mv.data.x, z: mv.data.z };
      await sleep(80);
    }
    const holdStoneRes = await aAct('hold_stone');
    check('エンチャント石を手に持てる（所持数はサーバー検証）',
      holdStoneRes.status === 200
      && holdStoneRes.data.holding && holdStoneRes.data.holding.kind === 'stone',
      JSON.stringify(holdStoneRes.data));
    const giveStoneRes = await aAct('give_stone', { toId: wp.playerId });
    const giverSave = await aFetch('/api/save');
    const targetSave = await wFetch('/api/save');
    check('手に持った石を近くの人にあげられ、両セーブの所持数が増減する',
      giveStoneRes.status === 200 && giveStoneRes.data.stones === 1
      && giverSave.data.save.stones === 1
      && targetSave.data.save.stones === 1,
      JSON.stringify([giveStoneRes.data, giverSave.data, targetSave.data]));
    const giveStoneAgain = await aAct('give_stone', { toId: wp.playerId });
    check('手に持っていない石はあげられない（複製防止）',
      giveStoneAgain.status === 409, JSON.stringify(giveStoneAgain));
    await saveStones(aFetch, 0);
    await sleep(400); // holdのレート制限（300ms）を避ける
    const holdStoneEmpty = await aAct('hold_stone');
    check('石を持っていない人は手に持てない（サーバー検証）',
      holdStoneEmpty.status === 409, JSON.stringify(holdStoneEmpty.data));

    // 図鑑の自己ベスト（book.max）がサーバーセーブを往復できること。
    // 形が違う図鑑エントリは穴塞ぎの型チェックで弾かれること
    const putBookSave = await aFetch('/api/save', {
      method: 'PUT',
      body: JSON.stringify({
        stones: 0, level: 1, xp: 0,
        book: { 'アジ': { n: 3, max: 25 }, 'タイ': { n: 1, max: 42 } },
      }),
    });
    const getBookSave = await aFetch('/api/save');
    check('図鑑の自己ベスト（n/max）がサーバーセーブに保存・復元できる',
      putBookSave.status === 200
      && getBookSave.data.save.book['アジ'].n === 3
      && getBookSave.data.save.book['アジ'].max === 25
      && getBookSave.data.save.book['タイ'].max === 42,
      JSON.stringify([putBookSave.status, getBookSave.data.save && getBookSave.data.save.book]));
    const putBadBook = await aFetch('/api/save', {
      method: 'PUT',
      body: JSON.stringify({ book: { 'アジ': { n: '3', max: 25 } } }),
    });
    const putBadBook2 = await aFetch('/api/save', {
      method: 'PUT',
      body: JSON.stringify({ book: { 'アジ': { n: 3, max: -1 } } }),
    });
    check('型が不正な図鑑エントリのセーブPUTは400',
      putBadBook.status === 400 && putBadBook2.status === 400,
      JSON.stringify([putBadBook.status, putBadBook2.status]));
    await aAct('leave');

    // ---- 最後に辞めた場所から開始 ----
    // 現在地（島削除でよりみち島へ戻された位置）から広場の決めた場所へ移動
    const moveToW = async (tx, tz, rotY = 0) => {
      let stuck = 0;
      for (let i = 0; i < 280 && Math.hypot(tx - wPos.x, tz - wPos.z) > 0.15; i++) {
        const dx = tx - wPos.x, dz = tz - wPos.z;
        const d = Math.hypot(dx, dz);
        const step = Math.min(1.7, d);
        const side = stuck >= 2 ? 1.0 : 0; // 障害物で止まったら横へ迂回
        const before = { ...wPos };
        const mv = await wAct('move', {
          x: wPos.x + dx / d * step - dz / d * side,
          z: wPos.z + dz / d * step + dx / d * side,
          rotY, moving: true,
        });
        wPos = { x: mv.data.x, z: mv.data.z };
        stuck = Math.hypot(wPos.x - before.x, wPos.z - before.z) < 0.1 ? stuck + 1 : 0;
        await sleep(80);
      }
      return wPos;
    };
    await moveToW(15, 36, 1.2);
    const leavePos = { ...wPos };
    await wAct('leave');
    const rejoin1 = await wFetch('/api/join', { method: 'POST', body: JSON.stringify({}) });
    wp = rejoin1.data;
    wPos = { x: wp.x, z: wp.z };
    check('退室→再入室で最後の場所（島・座標・向き）から始まる',
      rejoin1.data.restored === true && rejoin1.data.island === 'home'
      && Math.abs(wp.x - leavePos.x) < 0.2 && Math.abs(wp.z - leavePos.z) < 0.2
      && Math.abs(wp.rotY - 1.2) < 0.01,
      JSON.stringify({ leavePos, rejoin: rejoin1.data }));

    // 追加島で辞めて島が削除されたら、よりみち島の初期位置から
    const addPosIsland = await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        island: {
          id: 'posisle', name: '位置テスト島', icon: '🧭', ox: 0, oz: -300,
          requiredLevel: 1, merchant: '商人テスト',
          fish: [{ name: '位置テスト魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }],
        },
      }),
    });
    await moveToW(40.5, 4.5, 0);
    const sailPos = await sailRoute(wAct, 0, -300, [{ x: 130, z: -20 }, { x: 130, z: -307.5 }]);
    if (sailPos.pos) wPos = sailPos.pos;
    const subPos = subscribe(wp, WALLET_BASE);
    const snapPos = await subPos.waitFor((e) => e.event === 'snapshot');
    const mePos = snapPos.data.players.find((q) => q.id === wp.playerId);
    wPos = { x: mePos.x, z: mePos.z };
    await wAct('leave');
    subPos.close();
    const delPosIsland = await fetch(WALLET_BASE + '/api/admin/world/islands/posisle', {
      method: 'DELETE', headers: adminHeaders,
    });
    const rejoin2 = await wFetch('/api/join', { method: 'POST', body: JSON.stringify({}) });
    wp = rejoin2.data;
    wPos = { x: wp.x, z: wp.z };
    check('保存した島が削除されていたら初期位置から始まる',
      addPosIsland.status === 200 && delPosIsland.status === 200
      && rejoin2.data.restored === false && rejoin2.data.island === 'home'
      && wp.z >= 21 && wp.z <= 33 && Math.abs(wp.x) <= 30,
      JSON.stringify(rejoin2.data));

    // 保存座標が歩行範囲外になっていたら（島を移動）初期位置から
    await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        island: {
          id: 'posisle', name: '位置テスト島', icon: '🧭', ox: 0, oz: -300,
          requiredLevel: 1, merchant: '商人テスト',
          fish: [{ name: '位置テスト魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }],
        },
      }),
    });
    await moveToW(40.5, 4.5, 0);
    const sailPos2 = await sailRoute(wAct, 0, -300, [{ x: 130, z: -20 }, { x: 130, z: -307.5 }]);
    if (sailPos2.pos) wPos = sailPos2.pos;
    await wAct('leave');
    // 島を別の場所へ移すと、保存座標は歩行範囲外になる
    await fetch(WALLET_BASE + '/api/admin/world/islands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        island: {
          id: 'posisle', name: '位置テスト島', icon: '🧭', ox: -450, oz: -300,
          requiredLevel: 1, merchant: '商人テスト',
          fish: [{ name: '位置テスト魚', value: 50, weight: 10, minCm: 10, maxCm: 20, rarity: 'レア' }],
        },
      }),
    });
    const rejoin3 = await wFetch('/api/join', { method: 'POST', body: JSON.stringify({}) });
    wp = rejoin3.data;
    wPos = { x: wp.x, z: wp.z };
    check('範囲外の保存位置は初期位置から始まる',
      rejoin3.data.restored === false && rejoin3.data.island === 'home'
      && wp.z >= 21 && wp.z <= 33 && Math.abs(wp.x) <= 30,
      JSON.stringify(rejoin3.data));
    await fetch(WALLET_BASE + '/api/admin/world/islands/posisle', {
      method: 'DELETE', headers: adminHeaders,
    });
    await wAct('leave');

    // ---- 新竿・島限定餌/船を販売島で買える ----
    // Discord側残高を同期で大きくしてから、珊瑚島・火山島で購入する
    await fetch(WALLET_BASE + '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...syncHeaders },
      body: JSON.stringify({
        users: [{ id: '3333729501692698646', name: '財布テスト', balance: 50000 }],
        ackTxIds: [],
      }),
    });
    const rejoinShop = await wFetch('/api/join', {
      method: 'POST', body: JSON.stringify({ level: 15 }),
    });
    wp = rejoinShop.data;
    wPos = { x: wp.x, z: wp.z };
    await moveToW(40.5, 4.5, 0);
    // 船の上では買い物できない
    const launchShop = await wAct('boat_launch', { boatId: 'jet' });
    const buyOnBoat = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'coral', txId: 'buy:onboat1' }),
    });
    check('船の上では購入が拒否される',
      launchShop.data.ok === true && buyOnBoat.status === 409,
      JSON.stringify({ launchShop: launchShop.data, buyOnBoat: buyOnBoat.data }));
    await sleep(1100);
    const leaveShop = await wAct('boat_leave');
    if (leaveShop.data.ok) wPos = { x: leaveShop.data.x, z: leaveShop.data.z };
    await sleep(1100); // 出船レート制限（1秒）を避ける
    await moveToW(40.5, 4.5, 0); // 下船位置（桟橋北端）から船着き場へ戻る
    const sailSango = await sailRoute(wAct, 350, -362.5,
      [{ x: 170, z: -20 }, { x: 170, z: -390 }, { x: 390.5, z: -390 }]);
    if (sailSango.pos) wPos = sailSango.pos;
    const buyCoral = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'coral', txId: 'buy:coral1', price: 1 }),
    });
    const buyCoralBait = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'bait', itemId: 'coralshrimp', packs: 1, txId: 'buy:coralbait1' }),
    });
    const buyCoralBoat = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'boat', itemId: 'coralcat', txId: 'buy:coralboat1' }),
    });
    check('珊瑚島で珊瑚の竿・サンゴエビ・珊瑚カタマランを買える（価格はサーバー決定）',
      sailSango.leave && sailSango.leave.data.ok === true
      && buyCoral.status === 200 && buyCoral.data.spent === 3500
      && buyCoralBait.status === 200 && buyCoralBait.data.spent === 125
      && buyCoralBoat.status === 200 && buyCoralBoat.data.spent === 4000
      && buyCoralBoat.data.balance === 50000 - 3500 - 125 - 4000,
      JSON.stringify([buyCoral.data, buyCoralBait.data, buyCoralBoat.data]));
    await moveToW(390.5, -358, 0);
    const sailKazan = await sailRoute(wAct, -387.5, 225,
      [{ x: 390.5, z: -390 }, { x: 170, z: -390 }, { x: 170, z: 170 }, { x: -347, z: 170 }]);
    if (sailKazan.pos) wPos = sailKazan.pos;
    const buyVolcano = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'rod', itemId: 'volcano', txId: 'buy:volcano1' }),
    });
    const buyLavaBait = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'bait', itemId: 'lavaworm', packs: 1, txId: 'buy:lavabait1' }),
    });
    const buyLavaJet = await wFetch('/api/wallet/buy', {
      method: 'POST',
      body: JSON.stringify({ kind: 'boat', itemId: 'lavajet', txId: 'buy:lavajet1' }),
    });
    check('火山島で火山の竿・溶岩ミミズ・溶岩ジェットを買える',
      sailKazan.leave && sailKazan.leave.data.ok === true
      && buyVolcano.status === 200 && buyVolcano.data.spent === 15000
      && buyLavaBait.status === 200 && buyLavaBait.data.spent === 275
      && buyLavaJet.status === 200 && buyLavaJet.data.spent === 12000,
      JSON.stringify([buyVolcano.data, buyLavaBait.data, buyLavaJet.data]));
    // ---- 島解放（サーバー記録判定・上陸制限・釣果統計） ----
    const unlockNoAuth = await fetch(WALLET_BASE + '/api/islands/unlock');
    check('未ログインの解放状態取得は401', unlockNoAuth.status === 401);
    const unlock1 = await wFetch('/api/islands/unlock');
    check('解放状態API（新島は未解放・進捗と統計が返る）',
      unlock1.status === 200 && unlock1.data.ok === true
      && unlock1.data.islands.shonyu.unlocked === false
      && unlock1.data.islands.home.unlocked === true
      && unlock1.data.islands.shonyu.conditions.length === 3
      && unlock1.data.stats.totalCatches >= 1,
      JSON.stringify(unlock1.data).slice(0, 400));
    // セーブ申告（レベル・図鑑・累計）を盛っても解放できない
    const fakeBook = {};
    for (const isl of world0.islands) {
      for (const f of isl.fish.concat(isl.pondFish || [])) fakeBook[f.name] = { n: 99, max: 99 };
    }
    await wFetch('/api/save', {
      method: 'PUT',
      body: JSON.stringify({ level: 50, xp: 0, count: 99999, book: fakeBook }),
    });
    const unlock2 = await wFetch('/api/islands/unlock');
    check('セーブ申告（Lv50・図鑑全種・累計申告）だけでは解放できない',
      unlock2.data.islands.shonyu.unlocked === false
      && unlock2.data.islands.tenku.unlocked === false
      && unlock2.data.islands.shonyu.conditions
        .find((c) => c.type === 'level').done === true
      && unlock2.data.islands.shonyu.conditions
        .find((c) => c.type === 'quests').done === false,
      JSON.stringify(unlock2.data.islands.shonyu));
    const adminUnlock = await aFetch('/api/islands/unlock');
    check('管理者も解放条件が必要（全島解放の例外なし）',
      adminUnlock.data.bypass === false
      && adminUnlock.data.islands.tenku.unlocked === false
      && adminUnlock.data.islands.shonyu.unlocked === false,
      JSON.stringify(adminUnlock.data).slice(0, 200));
    // 管理者パネルTPで未解放島へ行っても釣り・ポータル移動はできない
    const aJoin2 = await aFetch('/api/join', { method: 'POST', body: JSON.stringify({}) });
    const ap2 = aJoin2.data;
    const aAct2 = async (type, extra = {}) => {
      const res = await fetch(WALLET_BASE + '/api/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: ap2.playerId, token: ap2.token, type, ...extra }),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const adminTpLocked = await aAct2('teleport', { islandId: 'shonyu' });
    // 桟橋へ歩いてキャストを試みる（未解放なのでサーバーが拒否する）
    let aPos2 = { x: ap2.x, z: ap2.z };
    if (adminTpLocked.data.ok) aPos2 = { x: adminTpLocked.data.x, z: adminTpLocked.data.z };
    for (let i = 0; i < 200 && Math.hypot(-1000 - aPos2.x, 1800 - aPos2.z) > 0.15; i++) {
      const dx = -1000 - aPos2.x, dz = 1800 - aPos2.z; // 鍾乳島の桟橋北端
      const d = Math.hypot(dx, dz);
      const step = Math.min(1.7, d);
      const mv = await aAct2('move', {
        x: aPos2.x + dx / d * step, z: aPos2.z + dz / d * step, rotY: 0, moving: true,
      });
      aPos2 = { x: mv.data.x, z: mv.data.z };
      await sleep(80);
    }
    const adminCastLocked = await aAct2('cast', { rodId: 'admin', power: 50, rotY: 0 });
    const adminBoatLocked = await aAct2('boat_launch', { boatId: 'adminboat' });
    check('管理者でも未解放島ではキャスト・出船できない',
      adminTpLocked.data.ok === true
      && adminCastLocked.status === 409
      && adminCastLocked.data.lockedIsland === 'shonyu'
      && String(adminCastLocked.data.error).includes('解放されていない')
      && adminBoatLocked.status === 409,
      JSON.stringify([adminCastLocked.data, adminBoatLocked.data]));
    await aAct2('teleport', { islandId: 'home' });
    await aAct2('leave');
    // 未解放島へはポータルでも行けない（よりみち島へ戻ってポータルで試す）
    await moveToW(-347, 229.5, 0);
    const sailHome = await sailRoute(wAct, 0, 0,
      [{ x: -347, z: 170 }, { x: 170, z: 170 }, { x: 170, z: -20 }]);
    check('既存島へ船で戻って上陸できる',
      sailHome.launch.data.ok === true
      && sailHome.leave && sailHome.leave.data.ok === true
      && sailHome.leave.data.island === 'home',
      JSON.stringify(sailHome.leave && sailHome.leave.data));
    if (sailHome.leave && sailHome.leave.data.ok) {
      wPos = { x: sailHome.leave.data.x, z: sailHome.leave.data.z };
    }
    await moveToW(48, 42, 0);
    const portalLocked = await wAct('portal', { islandId: 'shonyu' });
    check('未解放島へはポータルでも行けない（解放条件が返る）',
      portalLocked.status === 409
      && portalLocked.data.lockedIsland === 'shonyu'
      && String(portalLocked.data.error).includes('クエスト'),
      JSON.stringify(portalLocked.data));
    // 戻って釣ると釣果統計が増える（サーバー記録）
    const catchesBefore = unlock2.data.stats.totalCatches;
    await moveToW(0, 0, 0);
    const castHome = await wAct('cast', { rodId: 'wood', power: 50 });
    await sleep((castHome.data.biteInMs || 400) + 60);
    const hookHome = await wAct('hook');
    await sleep((hookHome.data.minReelMs || 1500) + 100);
    const reelHome = await wAct('reel_result', { success: true });
    const unlock3 = await wFetch('/api/islands/unlock');
    check('釣り上げがサーバー釣果統計に記録される',
      reelHome.data.caught === true
      && unlock3.data.stats.totalCatches === catchesBefore + 1
      && unlock3.data.stats.dexSpecies >= 1,
      JSON.stringify({ caught: reelHome.data.caught, stats: unlock3.data.stats }));
    await wAct('leave');
  } finally {
    walletServer.kill();
  }

  // ---- 解放状態の取得が遅い場合（joinの3.5秒打ち切りより遅い） ----
  {
    const SLOW_PORT = PORT + 4;
    const SLOW_BASE = `http://127.0.0.1:${SLOW_PORT}`;
    const slowServer = spawn('node', ['server.js'], {
      cwd: root,
      env: {
        ...guestEnv, PORT: String(SLOW_PORT),
        FISHING_UNLOCK_DELAY_MS: '4200',
        FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '400',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let slowHealth = null;
      for (let i = 0; i < 50; i++) {
        try {
          const res = await fetch(SLOW_BASE + '/api/health');
          if (res.ok) { slowHealth = await res.json(); break; }
        } catch (_) {}
        await sleep(100);
      }
      check('遅い解放取得サーバー起動', slowHealth && slowHealth.ok === true);
      const slowJoinRes = await fetch(SLOW_BASE + '/api/join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '遅延テスト', level: 32, rodId: 'carbon' }),
      });
      const slowJoin = await slowJoinRes.json().catch(() => ({}));
      check('解放取得が遅くても入室でき、join応答は判定保留（unlocks=null）',
        slowJoinRes.status === 200 && slowJoin.ok === true
        && slowJoin.unlocks === null,
        JSON.stringify(slowJoin).slice(0, 300));
      const slowSub = subscribe(slowJoin, SLOW_BASE);
      const unlockEv = await slowSub.waitFor(
        (e) => e.event === 'unlock_state'
          && e.data.unlocks && e.data.unlocks.islands.tenku.unlocked === true,
      ).catch(() => null);
      check('遅れて取得できた解放状態がSSE unlock_stateで届く',
        !!unlockEv, JSON.stringify(unlockEv && unlockEv.data).slice(0, 200));
      const slowAct = async (type, extra = {}) => {
        const res = await fetch(SLOW_BASE + '/api/action', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playerId: slowJoin.playerId, token: slowJoin.token, type, ...extra,
          }),
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
      };
      let slowPos = { x: slowJoin.x, z: slowJoin.z };
      const slowWalk = async (tx, tz) => {
        let stuck = 0;
        for (let i = 0; i < 320; i++) {
          const dx = tx - slowPos.x, dz = tz - slowPos.z;
          const d = Math.hypot(dx, dz);
          if (d < 0.15) break;
          const step = Math.min(1.7, d);
          const side = stuck >= 2 ? 1.2 : 0;
          const mv = await slowAct('move', {
            x: slowPos.x + dx / d * step - dz / d * side,
            z: slowPos.z + dz / d * step + dx / d * side,
            rotY: Math.atan2(-dx, -dz), moving: true,
          });
          stuck = Math.hypot(mv.data.x - slowPos.x, mv.data.z - slowPos.z) < 0.1
            ? stuck + 1 : 0;
          slowPos = { x: mv.data.x, z: mv.data.z };
          await sleep(80);
        }
      };
      await slowWalk(48, 42);
      const slowPortal = await slowAct('portal', { islandId: 'shonyu' });
      check('解放取得が遅かった人でもポータル移動できる',
        slowPortal.data.ok === true && slowPortal.data.island === 'shonyu',
        JSON.stringify(slowPortal.data));
      slowPos = { x: slowPortal.data.x, z: slowPortal.data.z };
      await slowWalk(-1000, 1800);
      const slowCast = await slowAct('cast', { rodId: 'carbon', power: 50, rotY: 0 });
      check('解放取得が遅かった人でもポータル島で釣れる',
        slowCast.data.ok === true, JSON.stringify(slowCast.data));
      await slowAct('leave');
      slowSub.close();
    } finally {
      slowServer.kill();
    }
  }

  // ---- 解放島（天空島）のショップ購入がデッドロックしないこと ----
  // walletBuy は財布ロック保持中に解放判定を呼ぶ。解放判定が同じ
  // ユーザーの財布ロックを再取得すると自己デッドロックで購入が
  // 永久に返らず、画面は「処理中だよ」のまま固まる（回帰防止）。
  {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const srvBuy = req(path.join(root, 'server.js'));
    const envKeys = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET',
      'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'FISHING_WALLET_STORE'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'test-client-secret',
      TURSO_DATABASE_URL: 'https://example.invalid',
      TURSO_AUTH_TOKEN: 'test-turso-token',
      FISHING_WALLET_STORE: 'memory',
    });
    try {
      const species = {};
      for (const f of srvBuy.FISH.slice(0, 110)) species[f.name] = 1;
      const seedUser = async (id, balance) => {
        await srvBuy.memoryStore.syncConfirm(
          [{ id, name: '天空購入テスト', balance }], []);
        await srvBuy.statsStore(srvBuy.authConfig()).put(id, {
          ...srvBuy.emptyCatchStats(),
          totalCatches: 1200, mutantCatches: 120, species,
        });
        return { id, name: '天空購入テスト' };
      };
      const withTimeout = (p, ms) => Promise.race([
        p, sleep(ms).then(() => ({ status: 0, data: { error: 'timeout' } })),
      ]);
      const richUser = await seedUser('9993729501692698601', 200000);
      const buyTenku = await withTimeout(srvBuy.walletBuy(
        srvBuy.memoryStore, richUser,
        { kind: 'rod', itemId: 'tenku', txId: 'buy:tenku1' },
        { islandId: 'tenku', level: 42, userId: richUser.id }), 5000);
      check('天空島解放済み・Lv42・残高ありで天空の竿を買える（固まらない）',
        buyTenku.status === 200 && buyTenku.data.spent === 180000
        && buyTenku.data.balance === 20000,
        JSON.stringify(buyTenku.data));
      const poorUser = await seedUser('9993729501692698602', 1000);
      const buyTenkuShort = await withTimeout(srvBuy.walletBuy(
        srvBuy.memoryStore, poorUser,
        { kind: 'rod', itemId: 'tenku', txId: 'buy:tenku-short' },
        { islandId: 'tenku', level: 42, userId: poorUser.id }), 5000);
      check('天空の竿は残高不足なら理由付きで返り固まらない',
        buyTenkuShort.status === 400
        && String(buyTenkuShort.data.error).includes('コインが足りない'),
        JSON.stringify(buyTenkuShort.data));
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  }

  // 2人入室
  const a = (await post('/api/join', { name: 'テストA', rodId: 'carbon', level: 4 })).data;
  const b = (await post('/api/join', { name: 'テストB<script>' })).data;
  check('A入室（広場スポーン＋z/向き＋竿/レベル）',
    a.ok && a.playerId && a.token && a.color && a.z >= 21 && a.z <= 33
    && Math.abs(a.x) <= 30 && a.rotY === 0
    && a.rodId === 'carbon' && a.level === 4,
    JSON.stringify(a));
  check('B入室＋名前サニタイズ', b.ok && !b.name.includes('<') && b.z >= 21 && b.z <= 33, b.name);
  check('未設定環境ではゲスト入室可（入力名を使用）',
    a.ok && a.name === 'テストA' && b.ok, JSON.stringify({ a: a.name, b: b.name }));
  // 長い航海や財布テストの間も無応答掃除で消えないよう heartbeat を送り続ける
  const keepAlive = setInterval(() => {
    act(a, 'heartbeat').catch(() => {});
    act(b, 'heartbeat').catch(() => {});
  }, 4000);
  const subA = subscribe(a);
  const subB = subscribe(b);
  const snap = await subB.waitFor((e) => e.event === 'snapshot');
  check('SSE snapshot（2人・z/向き含む）',
    snap.data.players.length === 2 && snap.data.count === 2
    && snap.data.players.every((p) => Number.isFinite(p.z) && Number.isFinite(p.rotY) && p.rodId && p.level >= 1));

  // 観戦用公開API: 認証なしで読め、CORS付き、私的情報を含まない
  {
    const res = await fetch(BASE + '/api/spectate');
    const spec = await res.json().catch(() => ({}));
    check('観戦API（認証なし・200・CORS）',
      res.status === 200 && spec.ok === true
      && res.headers.get('access-control-allow-origin') === '*',
      `${res.status} ${res.headers.get('access-control-allow-origin')}`);
    check('観戦API（2人・名前/位置/色/状態・count一致）',
      spec.count === 2 && Array.isArray(spec.players) && spec.players.length === 2
      && spec.players.some((p) => p.name === 'テストA')
      && spec.players.every((p) => Number.isFinite(p.x) && Number.isFinite(p.z)
        && Number.isFinite(p.y) && Number.isFinite(p.rotY) && p.color && p.state),
      JSON.stringify(spec.players));
    check('観戦API（私的情報を含まない）',
      spec.players.every((p) => !('token' in p) && !('discordId' in p)
        && !('coins' in p) && !('save' in p) && !('spectator' in p))
      && Array.isArray(spec.feed) && spec.feed.length <= 10
      && spec.feed.every((e) => !('id' in e)),
      JSON.stringify(spec).slice(0, 300));
  }

  const act = (p, type, extra = {}) =>
    post('/api/action', { playerId: p.playerId, token: p.token, type, ...extra });
  // 現在位置を追跡しながら少しずつ歩くヘルパー（速度検証に引っかからない歩行）
  const pos = new Map([[a.playerId, { x: a.x, z: a.z }], [b.playerId, { x: b.x, z: b.z }]]);
  const srvWalk = createRequire(import.meta.url)(path.join(root, 'server.js'));
  // 村の建物・崖を避けるBFS経路（2units格子）。直線が塞がれても辿り着ける
  function walkPath(sx, sz, tx, tz) {
    if (!srvWalk.inWalkArea(sx, sz) || !srvWalk.inWalkArea(tx, tz)) return [[tx, tz]];
    const key = (x, z) => `${x},${z}`;
    const start = [Math.round(sx / 2) * 2, Math.round(sz / 2) * 2];
    const goal = [Math.round(tx / 2) * 2, Math.round(tz / 2) * 2];
    const blocked = (x, z) => !srvWalk.inWalkArea(x, z)
      || srvWalk.insideObstacle(x, z) || srvWalk.inPond(x, z);
    if (blocked(goal[0], goal[1])) return [[tx, tz]];
    const prev = new Map([[key(...start), null]]);
    const q = [start];
    while (q.length) {
      const [x, z] = q.shift();
      if (x === goal[0] && z === goal[1]) break;
      for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2],
        [2, 2], [2, -2], [-2, 2], [-2, -2]]) {
        const nx = x + dx, nz = z + dz;
        if (prev.has(key(nx, nz)) || blocked(nx, nz)) continue;
        const rise = srvWalk.terrainHeightAt(nx, nz) - srvWalk.terrainHeightAt(x, z);
        if (rise > 0.5 * Math.hypot(dx, dz) + 0.01) continue;
        prev.set(key(nx, nz), [x, z]);
        q.push([nx, nz]);
      }
    }
    if (!prev.has(key(...goal))) return [[tx, tz]];
    const path = [];
    let cur = goal;
    while (cur) { path.push(cur); cur = prev.get(key(...cur)); }
    path.reverse();
    const waypoints = path.filter((_, i) => i % 4 === 0);
    waypoints.push([tx, tz]);
    return waypoints;
  }
  async function walkTo(p, tx, tz, retry = true) {
    const startPos = pos.get(p.playerId);
    const waypoints = walkPath(startPos.x, startPos.z, tx, tz);
    for (const [wx, wz] of waypoints) {
      let stuck = 0;
      for (let i = 0; i < 240; i++) {
        const cur = pos.get(p.playerId);
        const dx = wx - cur.x, dz = wz - cur.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.2) break;
        const step = Math.min(1.35, d); // 速度上限10.6×dt+0.9の範囲内
        const side = stuck >= 2 ? 1.0 : 0; // 障害物で止まったら横へ迂回
        const res = await act(p, 'move', {
          x: cur.x + (dx / d) * step - (dz / d) * side,
          z: cur.z + (dz / d) * step + (dx / d) * side,
          rotY: Math.atan2(-dx, -dz), moving: true, running: false,
        });
        if (!Number.isFinite(res.data.x)) break;
        pos.set(p.playerId, { x: res.data.x, z: res.data.z });
        stuck = Math.hypot(res.data.x - cur.x, res.data.z - cur.z) < 0.1 ? stuck + 1 : 0;
        if (stuck > 9) break;
        await sleep(45);
      }
    }
    const endPos = pos.get(p.playerId);
    if (retry && Math.hypot(tx - endPos.x, tz - endPos.z) > 2.5) {
      return walkTo(p, tx, tz, false);
    }
    await act(p, 'move', { ...pos.get(p.playerId), rotY: 0, moving: false, running: false });
    return pos.get(p.playerId);
  }
  const inWalk = (x, z) =>
    (x >= -46.5 && x <= 46.5 && z >= -0.6 && z <= 15)
    || (x >= -99 && x <= 99 && z >= 11.4 && z <= 135.6);

  // 自由移動: x/z/向きが他者に配信される
  await sleep(250);
  const moveRes = await act(a, 'move', {
    x: a.x + 0.8, z: a.z - 0.8, rotY: 0.7, moving: true, running: true,
  });
  check('移動受付（x/z/向き）', moveRes.data.ok === true
    && Math.hypot(moveRes.data.x - a.x, moveRes.data.z - a.z) > 0.3
    && Math.abs(moveRes.data.rotY - 0.7) < 0.01, JSON.stringify(moveRes.data));
  pos.set(a.playerId, { x: moveRes.data.x, z: moveRes.data.z });
  const moveEv = await subB.waitFor((e) => e.event === 'move' && e.data.id === a.playerId);
  check('移動が他者に配信（x/z/向き/走行）',
    Math.abs(moveEv.data.x - moveRes.data.x) < 0.01
    && Math.abs(moveEv.data.z - moveRes.data.z) < 0.01
    && Math.abs(moveEv.data.rotY - 0.7) < 0.01
    && moveEv.data.moving === true && moveEv.data.running === true);

  // テレポート・範囲外はクランプされる（海へは出ない）
  await sleep(120);
  const beforeTp = { ...pos.get(a.playerId) };
  const tp = await act(a, 'move', { x: 100, z: -100, rotY: 0, moving: true });
  check('テレポートは速度クランプ＋範囲内',
    tp.data.ok === true && inWalk(tp.data.x, tp.data.z)
    && Math.hypot(tp.data.x - beforeTp.x, tp.data.z - beforeTp.z) < 2.5
    && tp.data.z >= -0.6, JSON.stringify(tp.data));
  pos.set(a.playerId, { x: tp.data.x, z: tp.data.z });

  // ラバーバンディング対策: 送信間隔が空いても（回線遅延）、正常な走行速度
  // （走り9.0/s×0.7秒≒6.3の範囲内）で進んだ分はサーバーに切り捨てられない
  await sleep(700);
  const runFrom = { ...pos.get(a.playerId) };
  const runRes = await act(a, 'move', {
    x: runFrom.x, z: runFrom.z + 5.0, rotY: 0, moving: true, running: true,
  });
  check('間隔が空いた正常速度の移動は巻き戻されない',
    runRes.data.ok === true && Math.abs(runRes.data.z - (runFrom.z + 5.0)) < 0.05,
    JSON.stringify({ runFrom, runRes: runRes.data }));
  pos.set(a.playerId, { x: runRes.data.x, z: runRes.data.z });

  // 水に届かない陸地からはキャストできない（スポーン地点・パワー50）
  const plazaCast = await act(b, 'cast', { power: 50, rotY: 0 });
  check('水に届かない場所からのキャスト拒否', plazaCast.status === 409, JSON.stringify(plazaCast));

  // 2人とも桟橋へ歩いて移動
  const aPier = await walkTo(a, Math.max(-30, Math.min(30, pos.get(a.playerId).x)), 0);
  const bPier = await walkTo(b, Math.max(-30, Math.min(30, pos.get(b.playerId).x)), 0);
  check('桟橋へ歩行移動', aPier.z < 1 && bPier.z < 1,
    JSON.stringify({ aPier, bPier }));

  // 不正トークン拒否
  const bad = await post('/api/action', { playerId: a.playerId, token: 'wrong', type: 'cast' });
  check('不正トークン拒否', bad.status === 401);

  // 不正rodId/baitIdはフォールバック、パワーはクランプされる
  const badCast = await act(b, 'cast', { rodId: 'bogus-rod', baitId: 'bogus-bait', power: 999 });
  check('不正rodId/baitIdフォールバック＋パワークランプ',
    badCast.data.ok === true && badCast.data.rodId === 'wood'
    && badCast.data.baitId === null && badCast.data.power === 100,
    JSON.stringify(badCast.data));
  // 早合わせで逃げる
  const early = await act(b, 'hook');
  check('早合わせは逃げ', early.data.hooked === false && early.data.reason === 'early');
  await sleep(150);

  // profile同期（装備竿・レベルが他者に配信）
  await act(b, 'profile', { rodId: 'sky', level: 7 });
  const profEv = await subA.waitFor((e) => e.event === 'state' && e.data.id === b.playerId
    && e.data.rodId === 'sky' && e.data.level === 7);
  check('profile（竿/レベル）配信', !!profEv);

  // Aが竿/餌/パワー付きキャスト→Shakeで短縮→アタリ→フッキング→リール成功
  const cast = await act(a, 'cast', { rodId: 'carbon', baitId: 'squid', power: 90, level: 4 });
  check('キャスト受付＋遠投ウキ位置＋竿/餌反映',
    cast.data.ok && cast.data.bobber && cast.data.bobber.z < -8
    && cast.data.rodId === 'carbon' && cast.data.baitId === 'squid' && cast.data.power === 90,
    JSON.stringify(cast.data));
  check('魚は秘匿（応答に含まれない）', !('fish' in cast.data));
  const castAt = Date.now();
  const shake1 = await act(a, 'shake');
  check('Shakeでアタリ短縮',
    shake1.data.ok === true && shake1.data.reducedMs > 0
    && shake1.data.remainingMs < cast.data.biteInMs,
    JSON.stringify({ shake: shake1.data, biteInMs: cast.data.biteInMs }));
  await sleep(240);
  const shake2 = await act(a, 'shake');
  // 2回目は残り400ms下限に当たってほぼ短縮されない（後ろへもずれない）
  check('Shake連打も受付（下限あり・後ろへずれない）',
    shake2.data.ok === true && shake2.data.remainingMs <= 400
    && shake2.data.remainingMs < shake1.data.remainingMs,
    JSON.stringify(shake2.data));
  const moveWhileFishing = await act(a, 'move', { x: 0, z: 0, rotY: 0, moving: true });
  check('釣り中の移動は拒否', moveWhileFishing.status === 409);
  const biteEv = await subA.waitFor((e) => e.event === 'bite' && e.data.id === a.playerId);
  check('アタリ通知（Shakeで通常より早い）',
    !!biteEv && Date.now() - castAt < cast.data.biteInMs,
    `${Date.now() - castAt}ms vs biteInMs ${cast.data.biteInMs}`);
  const hook = await act(a, 'hook');
  check('フッキング成功＋強さ/竿性能提示',
    hook.data.hooked === true && hook.data.minReelMs > 0
    && hook.data.control === 10 && hook.data.resilience === 22
    && typeof hook.data.heavy === 'boolean',
    JSON.stringify(hook.data));

  // 最低時間未満の成功報告は拒否される
  const tooFast = await act(a, 'reel_result', { success: true });
  check('早すぎる成功報告を拒否', tooFast.status === 400);

  await sleep(hook.data.minReelMs + 250);
  const reelRes = await act(a, 'reel_result', { success: true });
  check('リール成功で釣果', reelRes.data.caught === true && reelRes.data.fish.price >= 1,
    JSON.stringify(reelRes.data));
  const catchEv = await subB.waitFor((e) => e.event === 'catch' && e.data.id === a.playerId);
  check('釣果が他者に配信', catchEv.data.fish.name === reelRes.data.fish.name);
  const f = catchEv.data.fish;
  const expectPrice = Math.max(1, Math.round(f.value * f.sizeFactor * f.mutationMult));
  check('価格計算が式通り', Math.abs(f.price - expectPrice) <= 1, `${f.price} vs ${expectPrice}`); // sizeFactor丸めで±1
  check('釣果にレアリティ/変異/重さ/XP',
    typeof f.rarity === 'string' && f.rarity.length > 0
    && typeof f.mutation === 'string' && f.mutationMult >= 1
    && f.weightKg > 0 && f.xp === Math.round(8 + f.price / 10),
    JSON.stringify(f));

  // ポータル移動（ゲスト環境は全島解放扱い）: よりみち広場→鍾乳島→釣り→帰還
  await walkTo(a, 48, 42);
  const portalGo = await act(a, 'portal', { islandId: 'shonyu' });
  check('ポータルで解放済みポータル島へ移動できる',
    portalGo.data.ok === true && portalGo.data.island === 'shonyu'
    && Math.abs(portalGo.data.x - (-960.4)) < 0.01
    && Math.abs(portalGo.data.z - 1842) < 0.01,
    JSON.stringify(portalGo.data));
  pos.set(a.playerId, { x: portalGo.data.x, z: portalGo.data.z });
  await act(a, 'profile', { level: 32 }); // 解放済みプレイヤー想定のレベル
  await walkTo(a, -1000, 1800);
  const portalCast = await act(a, 'cast', { rodId: 'carbon', power: 50, rotY: 0 });
  const portalShake = await act(a, 'shake');
  await sleep((portalShake.data.remainingMs || portalCast.data.biteInMs || 0) + 150);
  const portalBite = true;
  const portalHook = await act(a, 'hook');
  await sleep((portalHook.data.minReelMs || 0) + 250);
  const portalReel = await act(a, 'reel_result', { success: true });
  check('ポータル島の海で釣れる',
    portalCast.data.ok === true && !!portalBite
    && portalHook.data.hooked === true
    && portalReel.data.caught === true,
    JSON.stringify([portalCast.data, portalHook.data, portalReel.data]).slice(0, 300));
  await walkTo(a, -952, 1842);
  const portalBack = await act(a, 'portal', { islandId: 'home' });
  check('ポータルでよりみち島へ戻れる',
    portalBack.data.ok === true && portalBack.data.island === 'home'
    && Math.abs(portalBack.data.x - 39.6) < 0.01
    && Math.abs(portalBack.data.z - 42) < 0.01,
    JSON.stringify(portalBack.data));
  pos.set(a.playerId, { x: portalBack.data.x, z: portalBack.data.z });
  // はしご（崖の段差を登る／降りる。行き先はサーバー定義）
  await walkTo(a, 74, 98);
  const ladderUp = await act(a, 'ladder');
  check('はしごで段の上へ登れる',
    ladderUp.data.ok === true && ladderUp.data.up === true
    && Math.hypot(ladderUp.data.x - 74, ladderUp.data.z - 92) < 3.5,
    JSON.stringify(ladderUp.data));
  pos.set(a.playerId, { x: ladderUp.data.x, z: ladderUp.data.z });
  await sleep(900);
  const ladderDown = await act(a, 'ladder');
  check('はしごで段の下へ降りられる',
    ladderDown.data.ok === true && ladderDown.data.up === false
    && Math.hypot(ladderDown.data.x - 74, ladderDown.data.z - 98) < 3.5,
    JSON.stringify(ladderDown.data));
  pos.set(a.playerId, { x: ladderDown.data.x, z: ladderDown.data.z });
  const ladderFar = await act(a, 'ladder');
  check('はしごの近くでないと使えない（連続使用も制限）',
    ladderFar.data.ok !== true, JSON.stringify(ladderFar.data));
  await act(a, 'profile', { level: 4 });
  await walkTo(a, pos.get(a.playerId).x, 4.5);

  // 後から入った人にも全員の位置と向きが見える
  const c = (await post('/api/join', { name: 'テストC' })).data;
  const subC = subscribe(c);
  const snapC = await subC.waitFor((e) => e.event === 'snapshot');
  const aInSnap = snapC.data.players.find((p) => p.id === a.playerId);
  check('後入りsnapshotに位置/向き',
    snapC.data.players.length === 3 && aInSnap
    && Math.abs(aInSnap.z - pos.get(a.playerId).z) < 0.6
    && Number.isFinite(aInSnap.rotY), JSON.stringify(aInSnap));
  await act(c, 'leave');
  subC.close();

  // チャットとスタンプ
  await act(a, 'chat', { text: '釣れた！<b>テスト</b>' });
  const chatEv = await subB.waitFor((e) => e.event === 'chat' && e.data.id === a.playerId);
  check('チャット配信＋サニタイズ', chatEv.data.text.includes('釣れた') && !chatEv.data.text.includes('<'));
  await act(b, 'stamp', { stamp: '🎉' });
  const stampEv = await subA.waitFor((e) => e.event === 'stamp' && e.data.id === b.playerId);
  check('スタンプ配信', stampEv.data.stamp === '🎉');
  const badStamp = await act(b, 'stamp', { stamp: '💣' });
  check('不正スタンプ拒否', badStamp.status === 400 || badStamp.status === 429);

  // ---- 障害物の当たり判定（木・屋台を貫通できない） ----
  await walkTo(b, 24, 21);
  for (let i = 0; i < 6; i++) {
    const cur = pos.get(b.playerId);
    const res = await act(b, 'move', { x: 24, z: 27, rotY: 0, moving: true });
    pos.set(b.playerId, { x: res.data.x, z: res.data.z });
    await sleep(80);
    void cur;
  }
  const treePos = pos.get(b.playerId);
  check('木に当たり判定があり貫通できない',
    Math.hypot(treePos.x - 24, treePos.z - 27) >= 0.95,
    JSON.stringify(treePos));
  await walkTo(b, -33, 57);
  for (let i = 0; i < 6; i++) {
    const res = await act(b, 'move', { x: -33, z: 66.6, rotY: Math.PI, moving: true });
    pos.set(b.playerId, { x: res.data.x, z: res.data.z });
    await sleep(80);
  }
  const stallPos = pos.get(b.playerId);
  check('屋台に当たり判定があり貫通できない',
    Math.hypot(stallPos.x - (-33), stallPos.z - 66.6) >= 2.6,
    JSON.stringify(stallPos));
  await walkTo(b, 40.5, 4.5);

  // ---- 船の操縦・同乗・下船・運転手切断 ----
  const d = (await post('/api/join', { name: '運転手D', level: 12 })).data;
  const e = (await post('/api/join', { name: '同乗者E', level: 12 })).data;
  const subD = subscribe(d);
  const subE = subscribe(e);
  pos.set(d.playerId, { x: d.x, z: d.z });
  pos.set(e.playerId, { x: e.x, z: e.z });
  await walkTo(d, 40.5, 4.5);
  const launchD = await act(d, 'boat_launch', { boatId: 'woodboat' });
  check('船着き場で船を出して乗り込める',
    launchD.data.ok === true && launchD.data.x > 35 && launchD.data.z < 0,
    JSON.stringify(launchD.data));
  const launchEv = await subE.waitFor((ev) => ev.event === 'boat_launch' && ev.data.id === d.playerId);
  check('出船が他者に配信される', launchEv.data.boatId === 'woodboat');
  // 速度上限: いきなり遠くへは移動できない
  await sleep(80);
  const teleportBoat = await act(d, 'boat_move', { x: 200, z: -7.5, rotY: -Math.PI / 2, moving: true });
  check('船の移動は速度上限でクランプされる',
    teleportBoat.data.ok === true
    && Math.hypot(teleportBoat.data.x - launchD.data.x, teleportBoat.data.z - launchD.data.z) < 40,
    JSON.stringify(teleportBoat.data));
  // 陸地（桟橋）へ乗り上げられない
  let boatCur = { x: teleportBoat.data.x, z: teleportBoat.data.z };
  for (let i = 0; i < 10; i++) {
    const dx = 40.5 - boatCur.x, dz = 4.5 - boatCur.z;
    const dist = Math.hypot(dx, dz) || 1;
    const step = Math.min(3, dist);
    const res = await act(d, 'boat_move', {
      x: boatCur.x + dx / dist * step, z: boatCur.z + dz / dist * step,
      rotY: Math.PI / 2, moving: true,
    });
    boatCur = { x: res.data.x, z: res.data.z };
    await sleep(80);
  }
  check('船は陸地に乗り上げられない',
    boatCur.x > 52.8 || boatCur.z < -5.4,
    JSON.stringify(boatCur));
  // 遠くの人は同乗できない／近くなら同乗できる
  const farBoard = await act(e, 'boat_board', { driverId: d.playerId });
  check('船から遠いと同乗拒否', farBoard.status === 409, JSON.stringify(farBoard));
  await walkTo(e, 46, 4.5); // 桟橋東端（船に同乗できる距離）
  const boardE = await act(e, 'boat_board', { driverId: d.playerId });
  check('近くの船に同乗できる',
    boardE.data.ok === true && boardE.data.driverId === d.playerId,
    JSON.stringify(boardE.data));
  const passengerEv = await subD.waitFor((ev) => ev.event === 'boat_passenger' && ev.data.id === e.playerId);
  check('同乗が運転手に通知される', passengerEv.data.count === 1);
  const castRiding = await act(e, 'cast', { rodId: 'wood' });
  const castDriving = await act(d, 'cast', { rodId: 'wood' });
  check('同乗中・運転中は釣りができない',
    castRiding.status === 409 && castDriving.status === 409,
    JSON.stringify({ castRiding: castRiding.status, castDriving: castDriving.status }));
  // 操縦して沖へ出ると同乗者も一緒に移動する
  for (let i = 0; i < 5; i++) {
    const res = await act(d, 'boat_move', {
      x: boatCur.x + 3, z: boatCur.z - 3, rotY: -Math.PI / 4, moving: true,
    });
    boatCur = { x: res.data.x, z: res.data.z };
    await sleep(80);
  }
  const snapRide = await (async () => {
    const f = (await post('/api/join', { name: '確認F' })).data;
    const subF = subscribe(f);
    const snap = await subF.waitFor((ev) => ev.event === 'snapshot');
    await act(f, 'leave');
    subF.close();
    return snap;
  })();
  const eInSnap = snapRide.data.players.find((q) => q.id === e.playerId);
  const dInSnap = snapRide.data.players.find((q) => q.id === d.playerId);
  check('同乗者は船と一緒に移動しsnapshotにも船情報が入る',
    !!dInSnap.boat && dInSnap.boat.passengers.includes(e.playerId)
    && eInSnap.riding === d.playerId
    && Math.hypot(eInSnap.x - boatCur.x, eInSnap.z - boatCur.z) < 2.5
    && boatCur.x > 60,
    JSON.stringify({ boatCur, eInSnap, dBoat: dInSnap.boat }));
  // 沖では降りられない
  await sleep(1100);
  const leaveSea = await act(e, 'boat_leave');
  check('島の海岸から遠いと下船拒否', leaveSea.status === 409, JSON.stringify(leaveSea));
  // 運転手が切断したら同乗者は最寄りの船着き場へ戻る
  await act(d, 'leave');
  const rescuedEv = await subE.waitFor((ev) => ev.event === 'boat_left' && ev.data.reason === 'driver_gone');
  check('運転手切断で同乗者は船着き場へ戻される',
    rescuedEv.data.island === 'home' && rescuedEv.data.z >= -0.6 && rescuedEv.data.z <= 15,
    JSON.stringify(rescuedEv.data));
  pos.set(e.playerId, { x: rescuedEv.data.x, z: rescuedEv.data.z });
  await act(e, 'leave');
  subD.close(); subE.close();

  // 船着き場から遠い場所（桟橋の西端）でも、船が近ければ同乗できる
  const g = (await post('/api/join', { name: '運転手G', level: 12 })).data;
  const h = (await post('/api/join', { name: '同乗者H', level: 12 })).data;
  pos.set(g.playerId, { x: g.x, z: g.z });
  pos.set(h.playerId, { x: h.x, z: h.z });
  await walkTo(g, 40.5, 4.5);
  const launchG = await act(g, 'boat_launch', { boatId: 'woodboat' });
  let gBoat = { x: launchG.data.x, z: launchG.data.z };
  for (const pt of [{ x: 40.5, z: -20 }, { x: -55, z: -20 }, { x: -55, z: 4.5 }]) {
    for (let i = 0; i < 60 && Math.hypot(pt.x - gBoat.x, pt.z - gBoat.z) > 0.3; i++) {
      const dx = pt.x - gBoat.x, dz = pt.z - gBoat.z;
      const dist = Math.hypot(dx, dz);
      const step = Math.min(14, dist);
      const mv = await act(g, 'boat_move', {
        x: gBoat.x + dx / dist * step, z: gBoat.z + dz / dist * step,
        rotY: Math.atan2(-dx, -dz), moving: true,
      });
      if (mv.data.dropped) { await sleep(60); i--; continue; }
      gBoat = { x: mv.data.x, z: mv.data.z };
      await sleep(60);
    }
  }
  // hの歩行中、運転手gが無応答掃除（SSEなし約10秒）で消えないよう
  // heartbeatを送り続ける（実クライアントは5秒ごとに送る）
  const gKeepAlive = setInterval(() => { act(g, 'heartbeat').catch(() => {}); }, 2000);
  await walkTo(h, -46, 4.5); // 船着き場（40.5,4.5）から86以上離れた桟橋西端
  await sleep(1100);
  const boardH = await act(h, 'boat_board', { driverId: g.playerId });
  clearInterval(gKeepAlive);
  check('船着き場から遠くても船の近くなら同乗できる',
    launchG.data.ok === true && gBoat.x < -50
    && Math.hypot(gBoat.x - (-46), gBoat.z - 4.5) <= 12
    && boardH.data.ok === true && boardH.data.driverId === g.playerId,
    JSON.stringify({ gBoat, boardH: boardH.data }));
  await act(g, 'leave');
  await act(h, 'leave');

  // ---- Phase 2: 船と島 ----
  const YUNAGI_FISH = ['カサゴ', 'メバル', 'ホウボウ', 'アカハタ', 'シマアジ', 'イサキ', 'アオリイカ', 'カンパチ', 'キンメダイ', 'クエ', '夕凪タイ'];
  const HOSHI_FISH = ['メンダコ', 'ハダカイワシ', 'アンコウ', 'デメニギス', 'チョウチンアンコウ', 'リュウグウノツカイ', 'ダイオウイカ', 'ミツクリザメ', 'シーラカンス', '星屑クマ魚'];
  const SANGO_FISH = ['ルリスズメダイ', 'クマノミ', 'ナンヨウハギ', 'ハタタテダイ', 'ブダイ', 'ロウニンアジ', 'ナポレオンフィッシュ', '珊瑚クマ魚'];
  const KAZAN_FISH = ['火山エビ', 'アカマンボウ', 'バラムツ', 'オニキンメ', 'ヨロイザメ', 'ラブカ', 'メガマウス', '火山クマ魚'];
  async function catchOne(p, level = 12) {
    await act(p, 'profile', { rodId: 'carbon', level });
    const c = await act(p, 'cast', { rodId: 'carbon', power: 50, rotY: 0 });
    if (!c.data.ok) return c;
    await sleep(c.data.biteInMs + 450);
    const h = await act(p, 'hook');
    if (!h.data.hooked) return { status: 0, data: { ok: false, hook: h.data } };
    await sleep(h.data.minReelMs + 250);
    const r = await act(p, 'reel_result', { success: true });
    return { status: r.status, data: { ...r.data, island: c.data.island } };
  }
  // レベル不足: キャストはできるが underLevel フラグが立ち、ゲージの
  // 増え方はレベル差で変わる（差1=+20/秒〜差5以上=+5/秒）。
  // 満タンに必要な最短時間より早い成功申告はサーバーが拒否する。
  // その後失敗申告で状態を片付ける
  async function underLevelAttempt(p, level) {
    await act(p, 'profile', { rodId: 'carbon', level });
    const c = await act(p, 'cast', { rodId: 'carbon', power: 50, rotY: 0 });
    if (!c.data.ok) return { cast: c, hook: null, reel: null };
    await sleep(c.data.biteInMs + 450);
    const h = await act(p, 'hook');
    if (!h.data.hooked) return { cast: c, hook: h, reel: null };
    // 満タン最短時間（差1でも開始35→+20/秒で3.25秒）より短い時間で申告する
    await sleep(1200);
    const r = await act(p, 'reel_result', { success: true });
    const cleanup = await act(p, 'reel_result', { success: false });
    return { cast: c, hook: h, reel: r, cleanup };
  }

  // 船着き場から離れていると船を出せない／不正船も拒否
  await walkTo(a, -30, 4.5);
  const farSail = await act(a, 'boat_launch', { boatId: 'woodboat' });
  check('船着き場から離れると出船拒否', farSail.status === 409, JSON.stringify(farSail));
  const badBoat = await act(a, 'boat_launch', { boatId: 'bogus-boat' });
  check('不正な船IDで出船拒否', badBoat.status === 400, JSON.stringify(badBoat));
  const adminBoatDenied = await act(a, 'boat_launch', { boatId: 'adminboat' });
  check('管理者以外は運営の船を出せない', adminBoatDenied.status === 400, JSON.stringify(adminBoatDenied));

  // 船着き場へ歩いて船を出し、自分で操縦して夕凪島へ
  await walkTo(a, 40.5, 4.5);
  const launch1 = await act(a, 'boat_launch', { boatId: 'woodboat' });
  check('船を出して乗り込める', launch1.data.ok === true && launch1.data.x > 35,
    JSON.stringify(launch1.data));
  const sailEv = await subB.waitFor((e) => e.event === 'boat_launch' && e.data.id === a.playerId);
  check('出船が他者に配信（船種含む）', sailEv.data.boatId === 'woodboat');
  const seaCast = await act(a, 'cast', { rodId: 'carbon' });
  check('船の上（海上）のキャスト拒否', seaCast.status === 409, JSON.stringify(seaCast));
  // 操縦移動で夕凪島の船着き場近くまで行き、下船する
  let aBoat = { x: launch1.data.x, z: launch1.data.z };
  for (const pt of [{ x: 130, z: -20 }, { x: 365.5, z: -20 }, { x: 365.5, z: -7.5 }]) {
    for (let i = 0; i < 60 && Math.hypot(pt.x - aBoat.x, pt.z - aBoat.z) > 0.3; i++) {
      const dx = pt.x - aBoat.x, dz = pt.z - aBoat.z;
      const dist = Math.hypot(dx, dz);
      const step = Math.min(14, dist);
      const mv = await act(a, 'boat_move', {
        x: aBoat.x + dx / dist * step, z: aBoat.z + dz / dist * step,
        rotY: Math.atan2(-dx, -dz), moving: true,
      });
      if (mv.data.dropped) { await sleep(60); i--; continue; }
      aBoat = { x: mv.data.x, z: mv.data.z };
      await sleep(60);
    }
  }
  check('操縦移動で夕凪島の沖まで進める', aBoat.x > 350, JSON.stringify(aBoat));
  await sleep(1100);
  const arrive1 = await act(a, 'boat_leave');
  check('夕凪島で下船・下船位置が夕凪島桟橋',
    arrive1.data.ok === true && arrive1.data.island === 'yunagi'
    && arrive1.data.x > 325 && arrive1.data.z >= -0.6 && arrive1.data.z <= 15,
    JSON.stringify(arrive1.data));
  pos.set(a.playerId, { x: arrive1.data.x, z: arrive1.data.z });

  // 夕凪島の桟橋で釣ると夕凪島の魚だけが出る
  const yunagiCatch = await catchOne(a);
  check('夕凪島キャストは島判定yunagi', yunagiCatch.data.island === 'yunagi',
    JSON.stringify(yunagiCatch.data));
  check('夕凪島の魚だけが釣れる',
    yunagiCatch.data.caught === true && YUNAGI_FISH.includes(yunagiCatch.data.fish.name),
    JSON.stringify(yunagiCatch.data));

  // 船着き場から遠い海岸（夕凪島の東側）でも降りられる
  await walkTo(a, 365.5, 4.5);
  await sleep(1100);
  const launchCoast = await act(a, 'boat_launch', { boatId: 'woodboat' });
  let coastBoat = { x: launchCoast.data.x, z: launchCoast.data.z };
  for (const pt of [{ x: 435, z: -20 }, { x: 435, z: 60 }]) {
    for (let i = 0; i < 60 && Math.hypot(pt.x - coastBoat.x, pt.z - coastBoat.z) > 0.3; i++) {
      const dx = pt.x - coastBoat.x, dz = pt.z - coastBoat.z;
      const dist = Math.hypot(dx, dz);
      const step = Math.min(14, dist);
      const mv = await act(a, 'boat_move', {
        x: coastBoat.x + dx / dist * step, z: coastBoat.z + dz / dist * step,
        rotY: Math.atan2(-dx, -dz), moving: true,
      });
      if (mv.data.dropped) { await sleep(60); i--; continue; }
      coastBoat = { x: mv.data.x, z: mv.data.z };
      await sleep(60);
    }
  }
  await sleep(1100);
  const leaveCoast = await act(a, 'boat_leave');
  check('船着き場から遠い海岸でも下船でき、近い陸地に降りる',
    launchCoast.data.ok === true && coastBoat.z > 50
    && Math.hypot(coastBoat.x - 365.5, coastBoat.z - 4.5) > 50
    && leaveCoast.data.ok === true && leaveCoast.data.island === 'yunagi'
    && leaveCoast.data.x > 325 + 90 && leaveCoast.data.x <= 325 + 99
    && leaveCoast.data.z >= 11.4 && leaveCoast.data.z <= 135.6,
    JSON.stringify({ coastBoat, leaveCoast: leaveCoast.data }));
  pos.set(a.playerId, { x: leaveCoast.data.x, z: leaveCoast.data.z });

  // 夕凪島から星屑島へ操縦して移動
  await walkTo(a, 365.5, 4.5);
  const sail2 = await sailRoute((type, extra) => act(a, type, extra), -225, -300,
    [{ x: 170, z: -20 }, { x: 170, z: -390 }, { x: -184.5, z: -390 }]);
  check('星屑島へ操縦して到着・下船位置が星屑島桟橋',
    sail2.leave && sail2.leave.data.ok === true && sail2.leave.data.island === 'hoshikuzu'
    && sail2.pos.x > -225 && sail2.pos.z < -285 && sail2.pos.z >= -300.6,
    JSON.stringify(sail2));
  pos.set(a.playerId, sail2.pos);

  // 星屑島の桟橋で釣ると星屑島の魚だけが出る
  const hoshiCatch = await catchOne(a);
  check('星屑島キャストは島判定hoshikuzu', hoshiCatch.data.island === 'hoshikuzu',
    JSON.stringify(hoshiCatch.data));
  check('星屑島の魚だけが釣れる',
    hoshiCatch.data.caught === true && HOSHI_FISH.includes(hoshiCatch.data.fish.name),
    JSON.stringify(hoshiCatch.data));

  // レベル不足でもキャストできる。差1（Lv5→必要Lv6）は+20/秒
  const hoshiUnder = await underLevelAttempt(a, 5);
  check('レベル不足でも星屑島でキャスト可＋差1は+20/秒（Lv6必要）',
    hoshiUnder.cast.data.ok === true && hoshiUnder.cast.data.underLevel === true
    && hoshiUnder.cast.data.requiredLevel === 6 && hoshiUnder.cast.data.level === 5
    && hoshiUnder.cast.data.levelDiff === 1 && hoshiUnder.cast.data.underLevelGain === 20
    && hoshiUnder.hook.data.underLevel === true
    && hoshiUnder.hook.data.levelDiff === 1 && hoshiUnder.hook.data.underLevelGain === 20
    && hoshiUnder.hook.data.minReelMs === 3250,
    JSON.stringify({ cast: hoshiUnder.cast.data, hook: hoshiUnder.hook && hoshiUnder.hook.data }));
  check('レベル不足の短時間成功申告は拒否される（満タン最短時間のサーバー検証）',
    hoshiUnder.reel.status === 400 && hoshiUnder.reel.data.caught !== true,
    JSON.stringify(hoshiUnder.reel && hoshiUnder.reel.data));
  // 十分な時間をかければレベル不足でも釣れる（開始進捗エンチャントで短縮。
  // 差1・開始65→満タンまで+20/秒で1.75秒。サーバー最短はその85%）
  await act(a, 'profile', { rodId: 'carbon', level: 5 });
  const hoshiSlowCast = await act(a, 'cast', {
    rodId: 'carbon', power: 50, rotY: 0, enchant: { id: 'start1', tier: 3 },
  });
  await sleep((hoshiSlowCast.data.biteInMs || 0) + 450);
  const hoshiSlowHook = await act(a, 'hook');
  await sleep(2500);
  const hoshiSlowReel = await act(a, 'reel_result', { success: true });
  check('レベル不足でも十分な時間をかければ釣れる（差1はそこそこ進む）',
    hoshiSlowCast.data.underLevel === true && hoshiSlowHook.data.underLevel === true
    && hoshiSlowReel.data.caught === true
    && HOSHI_FISH.includes(hoshiSlowReel.data.fish.name),
    JSON.stringify({ cast: hoshiSlowCast.data, reel: hoshiSlowReel.data }));
  const hoshiCatch2 = await catchOne(a, 6);
  check('Lv6になると星屑島で釣れる',
    hoshiCatch2.data.caught === true && HOSHI_FISH.includes(hoshiCatch2.data.fish.name),
    JSON.stringify(hoshiCatch2.data));

  // 珊瑚島（新島・Lv8）へ操縦して移動
  await walkTo(a, -184.5, -295.5);
  const sail3 = await sailRoute((type, extra) => act(a, type, extra), 350, -362.5,
    [{ x: -184.5, z: -390 }, { x: 170, z: -390 }, { x: 390.5, z: -390 }]);
  check('珊瑚島へ操縦して到着・下船',
    sail3.leave && sail3.leave.data.ok === true && sail3.leave.data.island === 'sango'
    && sail3.pos.x > 350 && sail3.pos.z < -345,
    JSON.stringify(sail3));
  pos.set(a.playerId, sail3.pos);
  const sangoUnder = await underLevelAttempt(a, 3);
  check('レベル不足でも珊瑚島でキャスト可、差5は下限+5/秒で短時間では釣れない（Lv8必要）',
    sangoUnder.cast.data.ok === true && sangoUnder.cast.data.underLevel === true
    && sangoUnder.cast.data.requiredLevel === 8
    && sangoUnder.cast.data.levelDiff === 5 && sangoUnder.cast.data.underLevelGain === 5
    && sangoUnder.hook.data.levelDiff === 5 && sangoUnder.hook.data.underLevelGain === 5
    && sangoUnder.hook.data.minReelMs === 13000
    && sangoUnder.reel.status === 400 && sangoUnder.reel.data.caught !== true,
    JSON.stringify({ cast: sangoUnder.cast.data, hook: sangoUnder.hook && sangoUnder.hook.data,
      reel: sangoUnder.reel && sangoUnder.reel.data }));
  const sangoCatch = await catchOne(a, 8);
  check('珊瑚島の魚だけが釣れる',
    sangoCatch.data.island === 'sango' && sangoCatch.data.caught === true
    && SANGO_FISH.includes(sangoCatch.data.fish.name),
    JSON.stringify(sangoCatch.data));

  // 火山島（新島・Lv12）へ操縦して移動
  await walkTo(a, 390.5, -358);
  const sail4 = await sailRoute((type, extra) => act(a, type, extra), -387.5, 225,
    [{ x: 390.5, z: -390 }, { x: 170, z: -390 }, { x: 170, z: 170 }, { x: -347, z: 170 }]);
  check('火山島へ操縦して到着・下船',
    sail4.leave && sail4.leave.data.ok === true && sail4.leave.data.island === 'kazan'
    && sail4.pos.x < -340 && sail4.pos.z > 215 && sail4.pos.z < 240,
    JSON.stringify(sail4));
  pos.set(a.playerId, sail4.pos);
  const kazanUnder = await underLevelAttempt(a, 11);
  check('レベル不足でも火山島でキャスト可だが短時間では釣れない（Lv12必要）',
    kazanUnder.cast.data.ok === true && kazanUnder.cast.data.underLevel === true
    && kazanUnder.cast.data.requiredLevel === 12
    && kazanUnder.reel.status === 400 && kazanUnder.reel.data.caught !== true,
    JSON.stringify({ cast: kazanUnder.cast.data, reel: kazanUnder.reel && kazanUnder.reel.data }));
  const kazanCatch = await catchOne(a, 12);
  check('火山島の魚だけが釣れる',
    kazanCatch.data.island === 'kazan' && kazanCatch.data.caught === true
    && KAZAN_FISH.includes(kazanCatch.data.fish.name),
    JSON.stringify(kazanCatch.data));
  check('釣果にエンチャント石が付く（確率上書き環境）',
    kazanCatch.data.fish.enchantStone === true,
    JSON.stringify(kazanCatch.data.fish));

  // ゲスト環境でも定義配信は受けられる／管理APIは権限なし403
  const guestWorld = await (await fetch(BASE + '/api/world')).json();
  const guestAdmin = await post('/api/admin/world/islands', {
    island: { id: 'guestisle', name: 'ゲスト島', ox: 0, oz: -300, fish: [{ name: 'ゲスト魚', value: 10, weight: 1, minCm: 5, maxCm: 10, rarity: 'コモン' }] },
  });
  check('ゲスト環境の定義配信＋管理API権限なし403',
    guestWorld.ok === true && guestWorld.islands.length === 16
    && guestAdmin.status === 403,
    JSON.stringify({ islands: guestWorld.islands && guestWorld.islands.length, guestAdmin: guestAdmin.status }));
  check('snapshotにワールド定義が含まれる',
    !!(snap.data.world && snap.data.world.islands.length === 16),
    JSON.stringify(snap.data.world && snap.data.world.islands.map((i) => i.id)));

  // ---- 地形（大きい島・高低差・ため池） ----
  check('ワールド定義に池の魚が含まれる',
    guestWorld.islands.every((i) => Array.isArray(i.pondFish) && i.pondFish.length >= 4)
    && guestWorld.islands.find((i) => i.id === 'home').pondFish.some((f) => f.name === 'フナ'),
    JSON.stringify(guestWorld.islands.map((i) => [i.id, (i.pondFish || []).length])));
  // 丘の上へ歩いて登れる（高さが同期される）
  await walkTo(a, -387.5, 312);
  await walkTo(a, -342.5, 339); // 南側のなだらかな坂から登る
  const hillPos = await walkTo(a, -309.5, 312);
  const hillMove = await act(a, 'move', { x: hillPos.x, z: hillPos.z, rotY: 0, moving: false });
  check('丘の上へ移動でき高さが返る',
    Math.abs(hillPos.x + 309.5) < 3 && hillMove.data.y > 3,
    JSON.stringify({ hillPos, y: hillMove.data.y }));
  // 陸地（島の中央・南向き）では水に届かずキャスト拒否
  await walkTo(a, -387.5, 312);
  const landCast = await act(a, 'cast', { power: 50, rotY: Math.PI });
  check('陸地からのキャスト拒否', landCast.status === 409, JSON.stringify(landCast));
  // ため池の岸から池へキャストでき、淡水魚が釣れる
  await walkTo(a, -387.5, 340.5);
  await walkTo(a, -444.5, 340.5);
  const pondCast = await act(a, 'cast', { rodId: 'carbon', power: 50, rotY: 0 });
  check('ため池へキャストできる',
    pondCast.data.ok === true && pondCast.data.water === 'pond'
    && pondCast.data.bobber && pondCast.data.bobber.kind === 'pond',
    JSON.stringify(pondCast.data));
  await sleep((pondCast.data.biteInMs || 400) + 60);
  const pondHook = await act(a, 'hook');
  await sleep((pondHook.data.minReelMs || 1500) + 100);
  const pondReel = await act(a, 'reel_result', { success: true });
  check('ため池では淡水魚が釣れる',
    pondReel.data.caught === true
    && ['温泉フナ', '溶岩コイ', '火山ナマズ', '火山錦鯉'].includes(pondReel.data.fish.name),
    JSON.stringify(pondReel.data));
  // 池の中へは歩いて入れない（岸で止まるか、岸沿いに滑って回り込む）
  let pondWalk = { x: -444.5, z: 340.5 };
  let enteredPond = false;
  for (let i = 0; i < 30; i++) {
    const mv = await act(a, 'move', { x: pondWalk.x, z: pondWalk.z - 1.5, rotY: 0, moving: true });
    if (mv.data.ok && Number.isFinite(mv.data.z)) pondWalk = { x: mv.data.x, z: mv.data.z };
    // 火山島のため池中心(-444.5, 324)、楕円半径(22.5, 15)。歩行不可はe<0.82
    const e = ((pondWalk.x + 444.5) / 22.5) ** 2 + ((pondWalk.z - 324) / 15) ** 2;
    if (e < 0.82) enteredPond = true;
    await sleep(60);
  }
  pos.set(a.playerId, pondWalk);
  check('池の中へは入れない', !enteredPond, JSON.stringify(pondWalk));

  // ハマり防止：岩山の急斜面（南の崖際）へ押し続けても滑って抜けられる。
  // 下り斜面まで塞ぐと全方向が止まってしまう回帰の確認
  await walkTo(a, -459.5, 351); // 火山島ローカル(-72, 126) 岩山の南斜面
  let slopePos = { ...pos.get(a.playerId) };
  const slopeStart = { ...slopePos };
  let slopeY = null;
  for (let i = 0; i < 24; i++) {
    const mv = await act(a, 'move', {
      x: slopePos.x - 0.54, z: slopePos.z - 1.41, rotY: 0, moving: true,
    });
    if (mv.data.ok && Number.isFinite(mv.data.x)) {
      slopePos = { x: mv.data.x, z: mv.data.z };
      slopeY = mv.data.y;
    }
    await sleep(60);
  }
  pos.set(a.playerId, slopePos);
  check('急斜面と崖際から滑って抜けられる',
    Math.hypot(slopePos.x - slopeStart.x, slopePos.z - slopeStart.z) > 3
    && slopeY !== null && slopeY < 2.5,
    JSON.stringify({ slopeStart, slopePos, slopeY }));

  // 広場に戻る（脱出ワープ）：現在の島の広場中央へ。連打は429
  const warp = await act(a, 'return_to_plaza');
  check('広場に戻れる（現在の島の広場中央）',
    warp.data.ok === true && warp.data.island === 'kazan'
    && warp.data.x === -387.5 && warp.data.z === 261,
    JSON.stringify(warp.data));
  if (warp.data.ok) pos.set(a.playerId, { x: warp.data.x, z: warp.data.z });
  const warpAgain = await act(a, 'return_to_plaza');
  check('広場ワープの連打は429', warpAgain.status === 429,
    JSON.stringify(warpAgain.data));

  // 釣りの最中は広場ワープ不可
  await walkTo(a, -387.5, 225);
  const warpCast = await act(a, 'cast', { rodId: 'carbon', power: 50, rotY: 0 });
  const warpFishing = await act(a, 'return_to_plaza');
  check('釣りの最中は広場ワープ不可',
    warpCast.data.ok === true && warpFishing.status === 409,
    JSON.stringify({ warpCast: warpCast.data, warpFishing: warpFishing.data }));
  await sleep((warpCast.data.biteInMs || 400) + 60);
  const warpHook = await act(a, 'hook');
  await sleep((warpHook.data.minReelMs || 1500) + 100);
  await act(a, 'reel_result', { success: true });

  // 船の上では広場ワープ不可
  await walkTo(a, -347, 229.5);
  const warpLaunch = await act(a, 'boat_launch', { boatId: 'jet' });
  const warpBoat = await act(a, 'return_to_plaza');
  check('船の上では広場ワープ不可',
    warpLaunch.data.ok === true && warpBoat.status === 409,
    JSON.stringify({ warpLaunch: warpLaunch.data, warpBoat: warpBoat.data }));
  await sleep(1100);
  const warpLeave = await act(a, 'boat_leave');
  if (warpLeave.data.ok) pos.set(a.playerId, { x: warpLeave.data.x, z: warpLeave.data.z });

  // 柵なし・海岸のどこでも歩ける（火山島: 東の砂地→南の砂地→西の砂地→北側の砂地）
  const eastBeach = await walkTo(a, -290, 297);
  const southBeach = await walkTo(a, -387.5, 359.1);
  check('地形の外側の海岸（東・南の砂地）まで歩ける',
    eastBeach.x > -295 && Math.abs(eastBeach.z - 297) < 2
    && Math.abs(southBeach.x + 387.5) < 2 && southBeach.z > 356,
    JSON.stringify({ eastBeach, southBeach }));
  const beachCast = await act(a, 'cast', { rodId: 'carbon', power: 50, rotY: Math.PI });
  check('南の海岸から海へキャストできる',
    beachCast.data.ok === true && beachCast.data.water === 'sea',
    JSON.stringify(beachCast.data));
  await act(a, 'hook'); // 早合わせでキャンセル
  await sleep(150);
  const westBeach = await walkTo(a, -485, 297);
  const northStrip = await walkTo(a, -312.5, 237.6);
  check('海岸を回って西・北側の砂地まで歩ける',
    westBeach.x < -482 && Math.abs(westBeach.z - 297) < 2
    && Math.abs(northStrip.x + 312.5) < 2 && northStrip.z < 240,
    JSON.stringify({ westBeach, northStrip }));

  // ---- 新島（竜島・雪原島）へ操縦して釣る ----
  const RYU_FISH = ['タツノオトシゴ', 'ウミヘビ', 'ダイオウグソクムシ', 'フリソデウオ', 'ユメナマコ', 'ヨロイイソギンチャクエビ', 'リュウグウクマ魚', '竜クマ魚'];
  const YUKI_FISH = ['ホッケ', 'ニシン', 'タラ', 'カレイ', 'ホタテ', 'ズワイガニ', 'オヒョウ', '雪クマ魚'];
  await walkTo(a, -347, 229.5);
  await sleep(1100);
  const sailRyu = await sailRoute((type, extra) => act(a, type, extra), -712.5, -150,
    [{ x: -347, z: 170 }, { x: -560, z: 170 }, { x: -560, z: -160 }]);
  check('竜島へ操縦して到着・下船',
    sailRyu.leave && sailRyu.leave.data.ok === true && sailRyu.leave.data.island === 'ryu',
    JSON.stringify(sailRyu));
  pos.set(a.playerId, sailRyu.pos);
  await walkTo(a, -712.5, -150);
  const ryuCatch = await catchOne(a, 30);
  check('竜島の魚だけが釣れる',
    ryuCatch.data.island === 'ryu' && ryuCatch.data.caught === true
    && RYU_FISH.includes(ryuCatch.data.fish.name),
    JSON.stringify(ryuCatch.data));
  await walkTo(a, -672, -145.5);
  await sleep(1100);
  const sailYuki = await sailRoute((type, extra) => act(a, type, extra), 25, -537.5,
    [{ x: -560, z: -160 }, { x: -560, z: -560 }, { x: 65.5, z: -560 }]);
  check('雪原島へ操縦して到着・下船',
    sailYuki.leave && sailYuki.leave.data.ok === true && sailYuki.leave.data.island === 'yuki',
    JSON.stringify(sailYuki));
  pos.set(a.playerId, sailYuki.pos);
  await walkTo(a, 25, -537.5);
  const yukiCatch = await catchOne(a, 15);
  check('雪原島の魚だけが釣れる',
    yukiCatch.data.island === 'yuki' && yukiCatch.data.caught === true
    && YUKI_FISH.includes(yukiCatch.data.fish.name),
    JSON.stringify(yukiCatch.data));

  // ---- 水中の隠し場所＋エンチャント ----
  async function sailFrom(p, start, points) {
    let cur = { ...start };
    for (const pt of points) {
      for (let i = 0; i < 200; i++) {
        const dx = pt.x - cur.x, dz = pt.z - cur.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.4) break;
        const step = Math.min(28, d);
        const mv = await act(p, 'boat_move', {
          x: cur.x + dx / d * step, z: cur.z + dz / d * step,
          rotY: Math.atan2(-dx, -dz), moving: true,
        });
        if (mv.data.dropped) { await sleep(60); i--; continue; }
        if (!mv.data.ok) return { ok: false, pos: cur, moveError: mv };
        cur = { x: mv.data.x, z: mv.data.z };
        await sleep(60);
      }
    }
    return { ok: true, pos: cur };
  }
  await walkTo(a, 65.5, -533);
  await sleep(1100);
  const launchDeep = await act(a, 'boat_launch', { boatId: 'jet' });
  const toWhirl = await sailFrom(a,
    { x: launchDeep.data.x, z: launchDeep.data.z },
    [{ x: 65.5, z: -560 }, { x: -560, z: -560 }, { x: -825, z: -700 }, { x: -825, z: -962.5 }]);
  check('渦まで操縦できる',
    launchDeep.data.ok === true && toWhirl.ok === true
    && Math.hypot(toWhirl.pos.x + 825, toWhirl.pos.z + 962.5) <= 4.5,
    JSON.stringify({ launchDeep: launchDeep.data, toWhirl }));
  const diveA = await act(a, 'dive');
  check('渦から水中へ潜れる',
    diveA.data.ok === true && Math.abs(diveA.data.x) <= 34 && diveA.data.z >= 2376,
    JSON.stringify(diveA.data));
  pos.set(a.playerId, { x: diveA.data.x, z: diveA.data.z });
  const deepCast = await act(a, 'cast', { rodId: 'carbon', power: 50 });
  check('水中ではキャスト拒否', deepCast.status === 409, JSON.stringify(deepCast));
  const enchantFar = await act(a, 'enchant', { rodId: 'wood' });
  check('祭壇から遠いとエンチャント拒否', enchantFar.status === 409,
    JSON.stringify(enchantFar));
  await walkTo(a, 0, 2403.5);
  const enchant1 = await act(a, 'enchant', { rodId: 'wood' });
  check('祭壇でエンチャントできる（45種からランダム・段階つき）',
    enchant1.data.ok === true && enchant1.data.enchant.id
    && enchant1.data.enchant.tier >= 1 && enchant1.data.enchant.tier <= 3
    && enchant1.data.def && enchant1.data.def.name
    && ['コモン', 'レア', 'エピック', 'レジェンダリー', 'ミシック'].includes(enchant1.data.def.rarity)
    && enchant1.data.effects && Object.keys(enchant1.data.effects).length >= 1,
    JSON.stringify(enchant1.data));
  await sleep(900);
  const enchant2 = await act(a, 'enchant', { rodId: 'wood' });
  check('再エンチャントは毎回リセットで置き換わる',
    enchant2.data.ok === true && enchant2.data.enchant.id
    && enchant2.data.def && enchant2.data.def.name,
    JSON.stringify(enchant2.data));
  await act(a, 'profile', { rodId: 'wood', level: 30, enchantLevel: 3 });
  const enchantEv = await subB.waitFor(
    (e) => e.event === 'state' && e.data.id === a.playerId && e.data.enchantLevel === 3);
  check('エンチャント段階が他者に配信される', !!enchantEv,
    JSON.stringify(enchantEv && enchantEv.data));
  const surfaceA = await act(a, 'surface', { boatId: 'jet' });
  check('浮上すると渦の上に船が出る',
    surfaceA.data.ok === true && surfaceA.data.boatId === 'jet'
    && Math.hypot(surfaceA.data.x + 825, surfaceA.data.z + 962.5) <= 12,
    JSON.stringify(surfaceA.data));
  const toHome = await sailFrom(a,
    { x: surfaceA.data.x, z: surfaceA.data.z },
    [{ x: -825, z: -700 }, { x: -560, z: -560 }, { x: 170, z: -560 }, { x: 170, z: -20 }, { x: 40.5, z: -7.5 }]);
  await sleep(1100);
  const leaveHome = await act(a, 'boat_leave');
  check('浮上後に操縦してよりみち島へ戻れる',
    toHome.ok === true && leaveHome.data.ok === true && leaveHome.data.island === 'home',
    JSON.stringify({ toHome, leaveHome: leaveHome.data }));
  pos.set(a.playerId, { x: leaveHome.data.x, z: leaveHome.data.z });

  // エンチャント効果（先手必勝III＝開始進捗+30）がフック応答に乗る
  await walkTo(a, 0, 0);
  await act(a, 'profile', { rodId: 'carbon', level: 30 });
  const enchCast = await act(a, 'cast', {
    rodId: 'carbon', power: 50, enchant: { id: 'start1', tier: 3 },
  });
  await sleep((enchCast.data.biteInMs || 400) + 450);
  const enchHook = await act(a, 'hook');
  check('エンチャント効果がリールに反映される（開始進捗）',
    enchCast.data.ok === true && enchHook.data.hooked === true
    && enchHook.data.startProgress >= 29,
    JSON.stringify({ cast: enchCast.data, hook: enchHook.data }));
  await sleep((enchHook.data.minReelMs || 1500) + 250);
  await act(a, 'reel_result', { success: true });

  // ---- 魚を手に持つ／あげる ----
  await walkTo(b, 2, 0);
  const hold1 = await act(a, 'hold_fish', {
    fish: { name: 'イワシ', size: 15, mutation: 'なし', price: 15 },
  });
  const holdEv = await subB.waitFor(
    (e) => e.event === 'state' && e.data.id === a.playerId
      && e.data.holding && e.data.holding.name === 'イワシ');
  check('魚を手に持てる＋他者に表示が配信される',
    hold1.data.ok === true && hold1.data.holding.name === 'イワシ' && !!holdEv,
    JSON.stringify(hold1.data));
  await act(b, 'profile', { bagCount: 40 });
  const giveFull = await act(a, 'give_fish', { toId: b.playerId });
  check('相手のバッグ満杯ではあげられない',
    giveFull.status === 409, JSON.stringify(giveFull.data));
  await act(b, 'profile', { bagCount: 0 });
  await sleep(900); // give のレート制限（800ms）を避ける
  const give1 = await act(a, 'give_fish', { toId: b.playerId });
  const giftEv = await subB.waitFor((e) => e.event === 'fish_gift');
  check('近くの人に魚をあげられる＋相手に届く',
    give1.data.ok === true && give1.data.toName === b.name
    && giftEv.data.fish.name === 'イワシ' && giftEv.data.fromName === a.name,
    JSON.stringify({ give1: give1.data, gift: giftEv.data }));
  const hold2 = await act(a, 'hold_fish', {
    fish: { name: 'アジ', size: 20, mutation: '良型', price: 30 },
  });
  await walkTo(b, 40.5, 4.5);
  const giveFar = await act(a, 'give_fish', { toId: b.playerId });
  check('遠くの人にはあげられない',
    hold2.data.ok === true && giveFar.status === 409,
    JSON.stringify(giveFar.data));
  const unhold = await act(a, 'unhold_fish');
  check('手に持つのをやめられる',
    unhold.data.ok === true && unhold.data.holding === null,
    JSON.stringify(unhold.data));
  const holdCast = await act(a, 'cast', { rodId: 'carbon', power: 50 });
  const holdFishing = await act(a, 'hold_fish', {
    fish: { name: 'イワシ', size: 15, mutation: 'なし', price: 15 },
  });
  check('釣り中は手に持てない',
    holdCast.data.ok === true && holdFishing.status === 409,
    JSON.stringify(holdFishing.data));
  await sleep((holdCast.data.biteInMs || 400) + 450);
  const holdHook = await act(a, 'hook');
  await sleep((holdHook.data.minReelMs || 1500) + 250);
  await act(a, 'reel_result', { success: true });

  // 同乗者も一緒に潜り、船なし浮上は船着き場へ戻る
  await walkTo(b, 40.5, 0); // 桟橋北端（船着き場の船に同乗できる距離）
  await walkTo(a, 40.5, 4.5);
  await sleep(1100);
  const launchPair = await act(a, 'boat_launch', { boatId: 'jet' });
  const boardPair = await act(b, 'boat_board', { driverId: a.playerId });
  const toWhirl2 = await sailFrom(a,
    { x: launchPair.data.x, z: launchPair.data.z },
    [{ x: 170, z: -20 }, { x: 170, z: -560 }, { x: -560, z: -560 }, { x: -825, z: -700 }, { x: -825, z: -962.5 }]);
  const divePair = await act(a, 'dive');
  const divedEv = await subB.waitFor((e) => e.event === 'dived').catch(() => null);
  check('同乗者も一緒に水中へ潜る',
    launchPair.data.ok === true && boardPair.data.ok === true
    && toWhirl2.ok === true && divePair.data.ok === true && !!divedEv
    && divedEv.data.z >= 2376,
    JSON.stringify({ boardPair: boardPair.data, divePair: divePair.data, divedEv: divedEv && divedEv.data }));
  pos.set(a.playerId, { x: divePair.data.x, z: divePair.data.z });
  if (divedEv) pos.set(b.playerId, { x: divedEv.data.x, z: divedEv.data.z });
  const surfaceB = await act(b, 'surface', { boatId: null });
  check('船なしで浮上すると船着き場へ戻る',
    surfaceB.data.ok === true && surfaceB.data.island === 'home',
    JSON.stringify(surfaceB.data));
  pos.set(b.playerId, { x: surfaceB.data.x, z: surfaceB.data.z });
  const surfaceA2 = await act(a, 'surface', { boatId: 'jet' });
  const toHome2 = await sailFrom(a,
    { x: surfaceA2.data.x, z: surfaceA2.data.z },
    [{ x: -825, z: -700 }, { x: -560, z: -560 }, { x: 170, z: -560 }, { x: 170, z: -20 }, { x: 40.5, z: -7.5 }]);
  await sleep(1100);
  const leaveHome2 = await act(a, 'boat_leave');
  check('運転手も浮上して戻れる',
    surfaceA2.data.ok === true && toHome2.ok === true
    && leaveHome2.data.ok === true && leaveHome2.data.island === 'home',
    JSON.stringify({ surfaceA2: surfaceA2.data, leaveHome2: leaveHome2.data }));
  pos.set(a.playerId, { x: leaveHome2.data.x, z: leaveHome2.data.z });

  // 退室
  await act(b, 'leave');
  const leaveEv = await subA.waitFor((e) => e.event === 'leave' && e.data.id === b.playerId);
  check('退室通知', leaveEv.data.count === 1);

  const health2 = await (await fetch(BASE + '/api/health')).json();
  check('health人数', health2.players === 1, JSON.stringify(health2));

  subA.close(); subB.close();

  // ---- 天候・クエスト・鑑定・贈り物・保存ロック・住人・深海 ----
  const FEAT_PORT = PORT + 5;
  const FEAT_BASE = `http://127.0.0.1:${FEAT_PORT}`;
  const featServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(FEAT_PORT),
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'dummy',
      TURSO_DATABASE_URL: 'https://example.invalid',
      TURSO_AUTH_TOKEN: 'dummy',
      SESSION_SECRET: 'test-session-secret',
      FISHING_WALLET_STORE: 'memory',
      FISHING_WEATHER: 'rain',
      FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '400',
      FISHING_BOAT_SPEED_MULT: '20',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(FEAT_BASE + '/api/health');
        if (res.ok) break;
      } catch (_) {}
      await sleep(100);
    }
    const featCookie = (id, name) => {
      const payload = Buffer.from(JSON.stringify({
        id, name, exp: Date.now() + 900000,
      })).toString('base64url');
      const sig = crypto.createHmac('sha256', 'test-session-secret')
        .update(payload).digest().toString('base64url');
      return `fishing_session=${payload}.${sig}`;
    };
    const ckA = featCookie('1113729501692698644', '機能テストA'); // 管理者ID（魚付与でバッグを用意する）
    const ckB = featCookie('5555729501692698645', '機能テストB');
    const fFetch = async (pathname, ck, opts = {}) => {
      const res = await fetch(FEAT_BASE + pathname, {
        ...opts,
        headers: { 'Content-Type': 'application/json', Cookie: ck, ...(opts.headers || {}) },
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const fPost = (pathname, ck, body) => fFetch(pathname, ck, {
      method: 'POST', body: JSON.stringify(body || {}),
    });

    const featWorld = (await (await fetch(FEAT_BASE + '/api/world')).json());
    check('天候が配信される（雨固定・Luck+15）',
      featWorld.weather && featWorld.weather.id === 'rain'
      && featWorld.weather.luck === 15, JSON.stringify(featWorld.weather));
    check('住人NPCが全島にいる（依頼受注先含む）',
      Array.isArray(featWorld.npcs) && featWorld.npcs.length >= 10
      && featWorld.npcs.every((n) => n.name && n.lines && n.lines.length)
      && featWorld.npcs.some((n) => n.quest),
      JSON.stringify(featWorld.npcs && featWorld.npcs.length));
    check('深海（渦・深海魚6種）が配信される',
      featWorld.abyss && featWorld.abyss.vortex
      && featWorld.abyss.fish.length === 6
      && featWorld.abyss.fish.some((f) => f.rarity === 'シークレット'),
      JSON.stringify(featWorld.abyss && featWorld.abyss.vortex));
    // 深海バランス: Lv15・Luck0期待値（サイズ倍率平均1.15／固定サイズ0.7、
    // 二重変異込み実効期待倍率約1.4198）が雪原〜桜並みの400〜550に収まる
    const abyssEv = (() => {
      const pool = featWorld.abyss.fish;
      const totalW = pool.reduce((sum, f) => sum + f.weight, 0);
      return pool.reduce((sum, f) => sum + f.weight * f.value
        * (f.maxCm > f.minCm ? 1.15 : 0.7), 0) / totalW * 1.4198;
    })();
    check('深海はLv15・期待値400〜550（島の進行を飛ばさない）',
      featWorld.abyss.island.requiredLevel === 15
      && abyssEv >= 400 && abyssEv <= 550
      && featWorld.abyss.fish.find((f) => f.name === '深海クマ魚').value === 10000,
      JSON.stringify({ requiredLevel: featWorld.abyss.island.requiredLevel, abyssEv }));
    const featPage = await (await fetch(FEAT_BASE + '/')).text();
    check('天候・クエスト・鑑定・贈り物・保存・深海・住人のUIが配信される',
      featPage.includes('weatherAt') && featPage.includes('rainPoints')
      && featPage.includes('questtracker') && featPage.includes('renderShopQuest')
      && featPage.includes('appraiseFish') && featPage.includes('openGiftSend')
      && featPage.includes('toggleFishLock') && featPage.includes('buildAbyssZone')
      && featPage.includes('buildNpcs') && featPage.includes('受け取り箱'));
    check('クライアント表示が新バランスと一致（深海Lv15・鑑定12%3回・餌フォールバック）',
      featPage.includes('深海（Lv15〜）') && !featPage.includes('深海（Lv10〜）')
      && featPage.includes('価格の12%・最低10コイン')
      && featPage.includes('f.price * 0.12')
      && featPage.includes('鑑定は1匹3回までだよ')
      && featPage.includes("id: 'ryubait'")
      && featPage.includes('price: 170') && featPage.includes('mutationMaxLevel: 30')
      && featPage.includes("name: '深海クマ魚', value: 10000"));
    check('二重変異・新変異・石0.8%のクライアント表示が配信される',
      featPage.includes('id="adminvariant2"')
      && featPage.includes('宇宙は15倍')
      && featPage.includes('変異が2つ')
      && featPage.includes('合計は最大30倍')
      && featPage.includes('釣り上げるたび0.8%')
      && featPage.includes('fishMutations')
      && featPage.includes('appraiseBlockReason')
      && ['紅葉', '月光', '極光', '竜鱗', '宇宙'].every(
        (n) => featPage.includes(`'${n}': { icon:`)));

    const legacyBag = Array.from({ length: 40 }, () => (
      { name: 'アジ', price: 320, size: 20 }));
    const featInitA = await fPost('/api/wallet/init', ckA,
      { legacyCoins: 5000, legacyBag });
    check('旧申告ではバッグ・残高が増えない（機能テスト）',
      featInitA.data.ok && featInitA.data.bag.length === 0
      && featInitA.data.balance === 0 && featInitA.data.migratedCoins === 0,
      JSON.stringify(featInitA.data).slice(0, 200));
    await fPost('/api/wallet/init', ckB, { legacyCoins: 100, legacyBag: [] });
    // バッグは管理者パネルの魚付与で用意する（黄金アジ40匹）
    for (let i = 0; i < 4; i++) {
      await fPost('/api/admin/panel/grant-fish', ckA,
        { name: 'アジ', variant: '黄金', size: 30, count: 10 });
    }
    const featBagSeed = await fFetch('/api/wallet', ckA);
    check('機能テスト用バッグ初期化（付与で40匹）',
      featBagSeed.data.bag.length === 40,
      JSON.stringify(featBagSeed.data.bag.length));
    const featJoin = await fPost('/api/join', ckA, { name: '機能テストA' });
    check('機能テスト入室', featJoin.data.ok === true, JSON.stringify(featJoin.data).slice(0, 200));
    const featAct = (type, extra = {}) => fPost('/api/action', ckA, {
      playerId: featJoin.data.playerId, token: featJoin.data.token, type, ...extra,
    });

    // クエスト: 売却クエストが出るまで受注/放棄を繰り返す
    let sellQuest = null;
    for (let i = 0; i < 30 && !sellQuest; i++) {
      const acc = await fPost('/api/quests/accept', ckA, { giver: '商人まる' });
      if (!acc.data.ok) break;
      if (acc.data.quest.type === 'sell') sellQuest = acc.data.quest;
      else await fPost('/api/quests/abandon', ckA, { questId: acc.data.quest.id });
    }
    check('クエスト受注（売却クエスト生成）', !!sellQuest,
      JSON.stringify(sellQuest));
    const claimEarly = await fPost('/api/quests/claim', ckA,
      { questId: sellQuest.id });
    check('未達成クエストの報告は409', claimEarly.status === 409,
      JSON.stringify(claimEarly.data));

    // 保存ロック: 1匹ロックして全て売る→残る
    const walletA1 = await fFetch('/api/wallet', ckA);
    const lockId = walletA1.data.bag[0].id;
    const lockRes = await fPost('/api/wallet/lock', ckA,
      { fishId: lockId, locked: true });
    check('魚を保存（ロック）できる',
      lockRes.data.ok && lockRes.data.locked === true
      && lockRes.data.bag.find((f) => f.id === lockId).locked === true);
    const sellLocked = await fPost('/api/wallet/sell', ckA,
      { fishIds: [lockId] });
    check('保存中の魚の個別売却は409', sellLocked.status === 409,
      JSON.stringify(sellLocked.data));
    const appraiseLocked = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId });
    check('保存中の魚の鑑定は409', appraiseLocked.status === 409);
    const giftLocked = await fPost('/api/gifts/send', ckA,
      { fishId: lockId, toId: '5555729501692698645', message: 'x' });
    check('保存中の魚の贈り物は409', giftLocked.status === 409);
    const holdLocked = await featAct('hold_fish', { fishId: lockId });
    check('保存中の魚は手に持てない', holdLocked.status === 409,
      JSON.stringify(holdLocked.data));
    const sellAllFeat = await fPost('/api/wallet/sell', ckA, { all: true });
    check('全て売るでも保存中の魚は売られない',
      sellAllFeat.data.ok && sellAllFeat.data.soldCount === 39
      && sellAllFeat.data.bag.length === 1
      && sellAllFeat.data.bag[0].id === lockId,
      JSON.stringify(sellAllFeat.data).slice(0, 300));

    // クエスト達成→報告→報酬
    const questsAfterSell = await fFetch('/api/quests', ckA);
    const doneQuest = questsAfterSell.data.quests.find((q) => q.id === sellQuest.id);
    check('売却でクエスト進捗が進み達成になる',
      !!doneQuest && doneQuest.done === true, JSON.stringify(doneQuest));
    // クエスト報酬の台帳IDを別取引で先に使うと、報告は409になり
    // クエストは消費されない（報酬だけ消える／二重払いにならない）
    const poisonBuy = await fPost('/api/wallet/buy', ckA,
      { kind: 'bait', itemId: 'worm', packs: 1, txId: 'quest:' + sellQuest.id });
    const claimPoisoned = await fPost('/api/quests/claim', ckA,
      { questId: sellQuest.id });
    const questsAfterPoison = await fFetch('/api/quests', ckA);
    check('台帳ID競合ではクエスト報酬が成立せずクエストも残る',
      poisonBuy.data.ok === true && claimPoisoned.status === 409
      && questsAfterPoison.data.quests.some(
        (q) => q.id === sellQuest.id && q.done === true),
      JSON.stringify([poisonBuy.data.ok, claimPoisoned.status,
        questsAfterPoison.data.quests.map((q) => q.id)]));
    await fPost('/api/quests/abandon', ckA, { questId: sellQuest.id });
    sellQuest = null;
    for (let i = 0; i < 30 && !sellQuest; i++) {
      const acc = await fPost('/api/quests/accept', ckA, { giver: '商人まる' });
      if (!acc.data.ok) break;
      if (acc.data.quest.type === 'sell') sellQuest = acc.data.quest;
      else await fPost('/api/quests/abandon', ckA, { questId: acc.data.quest.id });
    }
    await fPost('/api/admin/panel/grant-fish', ckA,
      { name: 'アジ', variant: '黄金', size: 30, count: 10 });
    const bagForAppraise = (await fFetch('/api/wallet', ckA)).data.bag
      .filter((f) => !f.locked);
    const appraiseFirst = await fPost('/api/wallet/appraise', ckA,
      { fishId: bagForAppraise[0].id, txId: 'appraise:reuse1' });
    const appraiseReuse = await fPost('/api/wallet/appraise', ckA,
      { fishId: bagForAppraise[1].id, txId: 'appraise:reuse1' });
    check('鑑定の取引IDを別の魚に再利用すると409で無料鑑定にならない',
      appraiseFirst.data.ok === true && appraiseReuse.status === 409,
      JSON.stringify([appraiseFirst.data.ok, appraiseReuse.status]));
    const sellAllFeat2 = await fPost('/api/wallet/sell', ckA, { all: true });
    const balBeforeClaim = sellAllFeat2.data.balance;
    const claimRes = await fPost('/api/quests/claim', ckA,
      { questId: sellQuest.id });
    check('クエスト報告で報酬コイン＋XP',
      claimRes.data.ok && claimRes.data.rewardCoins === sellQuest.rewardCoins
      && claimRes.data.rewardXp === sellQuest.rewardXp
      && claimRes.data.balance === balBeforeClaim + sellQuest.rewardCoins,
      JSON.stringify(claimRes.data).slice(0, 300));
    const claimAgain = await fPost('/api/quests/claim', ckA,
      { questId: sellQuest.id });
    check('クエスト報酬の二重受け取りは不可', claimAgain.status === 404);
    // 同時3つ上限
    for (let i = 0; i < 3; i++) {
      await fPost('/api/quests/accept', ckA, { giver: '釣り人げん' });
    }
    const accept4th = await fPost('/api/quests/accept', ckA, { giver: '商人まる' });
    check('クエストは同時に3つまで', accept4th.status === 409,
      JSON.stringify(accept4th.data));
    const questsList = await fFetch('/api/quests', ckA);
    for (const q of questsList.data.quests) {
      await fPost('/api/quests/abandon', ckA, { questId: q.id });
    }
    const questsEmpty = await fFetch('/api/quests', ckA);
    check('クエスト放棄で空になる', questsEmpty.data.quests.length === 0);

    // 鑑定: ロック解除→鑑定料が引かれる
    await fPost('/api/wallet/lock', ckA, { fishId: lockId, locked: false });
    const balBeforeAppraise = (await fFetch('/api/wallet', ckA)).data.balance;
    const appraiseRes = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId, txId: 'appraise:test-1' });
    // 黄金アジ（価格160）の鑑定料は12%で20コイン
    check('鑑定で料金が引かれ結果が返る（料金は価格の12%）',
      appraiseRes.data.ok && appraiseRes.data.fee === 20
      && appraiseRes.data.balance === balBeforeAppraise - appraiseRes.data.fee
      && typeof appraiseRes.data.changed === 'boolean',
      JSON.stringify(appraiseRes.data).slice(0, 300));
    const appraiseDup = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId, txId: 'appraise:test-1' });
    check('鑑定の二重実行は冪等', appraiseDup.data.duplicate === true
      && appraiseDup.data.balance === appraiseRes.data.balance);
    // 鑑定は1匹3回まで（残り2回は成功し、4回目は409）
    const appraise2nd = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId, txId: 'appraise:test-2' });
    const appraise3rd = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId, txId: 'appraise:test-3' });
    const appraise4th = await fPost('/api/wallet/appraise', ckA,
      { fishId: lockId, txId: 'appraise:test-4' });
    const bagAfterAppraise = (await fFetch('/api/wallet', ckA)).data.bag
      .find((f) => f.id === lockId);
    check('鑑定は1匹3回まで（4回目は409）',
      appraise2nd.data.ok === true && appraise3rd.data.ok === true
      && appraise4th.status === 409
      && bagAfterAppraise && bagAfterAppraise.appraised === 3,
      JSON.stringify([appraise2nd.data.ok, appraise3rd.data.ok,
        appraise4th.status, bagAfterAppraise && bagAfterAppraise.appraised]));

    // 贈り物: 検索→送信→相手の受け取り箱→受け取り
    const searchRes = await fFetch(
      '/api/gifts/search?q=' + encodeURIComponent('機能テストB'), ckA);
    check('送り先をDiscord名で検索できる',
      searchRes.data.ok && searchRes.data.accounts.length === 1
      && searchRes.data.accounts[0].id === '5555729501692698645',
      JSON.stringify(searchRes.data));
    const giftSendRes = await fPost('/api/gifts/send', ckA, {
      fishId: lockId, toId: '5555729501692698645', message: 'テストの手紙',
    });
    check('魚を手紙付きで送れる（自分のバッグから消える）',
      giftSendRes.data.ok && giftSendRes.data.bag.length === 0,
      JSON.stringify(giftSendRes.data).slice(0, 250));
    const giftsB = await fFetch('/api/gifts', ckB);
    check('相手の受け取り箱に届く（手紙付き）',
      giftsB.data.gifts.length === 1
      && giftsB.data.gifts[0].message === 'テストの手紙'
      && giftsB.data.gifts[0].fromName === '機能テストA',
      JSON.stringify(giftsB.data).slice(0, 300));
    const giftClaimRes = await fPost('/api/gifts/claim', ckB,
      { giftId: giftsB.data.gifts[0].id });
    check('受け取り箱から魚を受け取れる',
      giftClaimRes.data.ok && giftClaimRes.data.bag.length === 1
      && giftClaimRes.data.gifts.length === 0,
      JSON.stringify(giftClaimRes.data).slice(0, 300));
    const giftClaimAgain = await fPost('/api/gifts/claim', ckB,
      { giftId: giftsB.data.gifts[0].id });
    check('贈り物の二重受け取りは不可', giftClaimAgain.status === 404);

    // 二重変異: 付与（合計上限）・鑑定対象外・保存・手持ち・贈り物・売却
    const grantCap = await fPost('/api/admin/panel/grant-fish', ckA,
      { name: 'アジ', variant: '宇宙', variant2: '極光', size: 30, count: 1 });
    const capFishBag = grantCap.data.bag.find(
      (f) => f.mutations && f.mutations.length === 2);
    check('二重変異の魚をバッグに入れられ合計30倍で価格が付く',
      grantCap.status === 200 && !!capFishBag
      && capFishBag.mutations.map((m) => m.name).join() === '宇宙,極光'
      && capFishBag.mutation === '宇宙' && capFishBag.mutation2 === '極光'
      && capFishBag.mutationMult === 30 && capFishBag.price === 960,
      JSON.stringify(capFishBag));
    const grantSameMut = await fPost('/api/admin/panel/grant-fish', ckA,
      { name: 'アジ', variant: '宇宙', variant2: '宇宙', size: 30, count: 1 });
    check('同じ変異2つの付与は400で拒否される',
      grantSameMut.status === 400, JSON.stringify(grantSameMut.data));
    const appraiseCap = await fPost('/api/wallet/appraise', ckA,
      { fishId: capFishBag.id, txId: 'appraise:cap-1' });
    check('合計30倍到達の魚は鑑定対象外（409）',
      appraiseCap.status === 409, JSON.stringify(appraiseCap.data));
    await fPost('/api/wallet/lock', ckA,
      { fishId: capFishBag.id, locked: true });
    const sellAllCap = await fPost('/api/wallet/sell', ckA, { all: true });
    const bagAfterSellAllCap = (await fFetch('/api/wallet', ckA)).data.bag;
    check('保存中の二重変異魚は全て売るでも残る',
      sellAllCap.data.ok === false
      && bagAfterSellAllCap.length === 1
      && bagAfterSellAllCap[0].id === capFishBag.id,
      JSON.stringify(sellAllCap.data).slice(0, 250));
    await fPost('/api/wallet/lock', ckA,
      { fishId: capFishBag.id, locked: false });
    await sleep(450); // hold_fish のレート制限（300ms）回避
    const holdCap = await featAct('hold_fish', { fishId: capFishBag.id });
    check('二重変異魚を手に持てて両方の変異が配信される',
      holdCap.status === 200 && holdCap.data.holding
      && holdCap.data.holding.mutations.length === 2
      && holdCap.data.holding.mutation2 === '極光',
      JSON.stringify(holdCap.data));
    await featAct('unhold_fish');
    const giftCapSend = await fPost('/api/gifts/send', ckA, {
      fishId: capFishBag.id, toId: '5555729501692698645',
      message: '二重変異だよ',
    });
    const giftsCapB = await fFetch('/api/gifts', ckB);
    const capGift = giftsCapB.data.gifts.find(
      (g) => g.fish && g.fish.mutations && g.fish.mutations.length === 2);
    check('二重変異魚を贈り物で送れて受け取り箱にも両変異が残る',
      giftCapSend.data.ok && !!capGift
      && capGift.fish.mutations.map((m) => m.name).join() === '宇宙,極光'
      && capGift.price === 960,
      JSON.stringify(giftsCapB.data).slice(0, 300));
    const capClaim = await fPost('/api/gifts/claim', ckB,
      { giftId: capGift.id });
    const capClaimed = capClaim.data.bag.find(
      (f) => f.mutations && f.mutations.length === 2);
    const capSell = await fPost('/api/wallet/sell', ckB,
      { fishIds: [capClaimed.id], txId: 'test-cap-sell' });
    check('受け取った二重変異魚を合計30倍の価格で売れる',
      capClaim.data.ok && !!capClaimed && capClaimed.price === 960
      && capSell.data.ok && capSell.data.soldTotal === 960,
      JSON.stringify([capClaimed, capSell.data]).slice(0, 300));
    // 二重変異の鑑定: 低い方（良型→泡）だけが上がるか変化なし
    const grantLowDouble = await fPost('/api/admin/panel/grant-fish', ckA,
      { name: 'アジ', variant: '発光', variant2: '良型', size: 30, count: 1 });
    const lowDouble = grantLowDouble.data.bag.find(
      (f) => f.mutations && f.mutations.length === 2);
    const appraiseDouble = await fPost('/api/wallet/appraise', ckA,
      { fishId: lowDouble.id, txId: 'appraise:double-1' });
    const lowAfter = appraiseDouble.data.bag.find((f) => f.id === lowDouble.id);
    check('二重変異の鑑定は低い方だけが1段階上がる（または変化なし）',
      lowDouble.price === 144 && appraiseDouble.data.ok
      && appraiseDouble.data.fee === 18
      && ((appraiseDouble.data.changed === false
        && appraiseDouble.data.toMutations.join() === '発光,良型'
        && lowAfter.price === 144)
        || (appraiseDouble.data.changed === true
          && appraiseDouble.data.toMutations.join() === '発光,泡'
          && lowAfter.price === 192))
      && lowAfter.appraised === 1,
      JSON.stringify([lowDouble, appraiseDouble.data]).slice(0, 350));
    await fPost('/api/wallet/sell', ckA, { all: true });

    // 深海: 船でブイへ→潜る→深海魚を釣る→浮上
    const diveNoBoat = await featAct('dive_abyss');
    check('船なしでは深海へ潜れない', diveNoBoat.status === 409);
    // 船着き場（桟橋東端）まで歩く。スポーン位置によっては直線だと
    // 村の建物に引っかかるため、桟橋中央を経由する
    let walkCur = { x: featJoin.data.x, z: featJoin.data.z };
    for (const wp of [{ x: 0, z: 4.5 }, { x: 40.5, z: 4.5 }]) {
      for (let i = 0; i < 200
          && Math.hypot(wp.x - walkCur.x, wp.z - walkCur.z) > 0.6; i++) {
        const dx = wp.x - walkCur.x, dz = wp.z - walkCur.z;
        const d = Math.hypot(dx, dz);
        const step = Math.min(1.7, d);
        const mv = await featAct('move', {
          x: walkCur.x + dx / d * step, z: walkCur.z + dz / d * step,
          rotY: Math.atan2(-dx, -dz), moving: true,
        });
        if (mv.data.ok && Number.isFinite(mv.data.x)) {
          walkCur = { x: mv.data.x, z: mv.data.z };
        }
        await sleep(80);
      }
    }
    await sleep(1100);
    const featLaunch = await featAct('boat_launch', { boatId: 'jet' });
    check('深海テスト用に出船', featLaunch.data.ok === true,
      JSON.stringify(featLaunch.data).slice(0, 200));
    let boatCur = { x: featLaunch.data.x, z: featLaunch.data.z };
    for (const pt of [{ x: 170, z: -20 }, { x: 170, z: 170 }, { x: 425, z: 170 }, { x: 425, z: 475 }]) {
      for (let i = 0; i < 160 && Math.hypot(pt.x - boatCur.x, pt.z - boatCur.z) > 0.5; i++) {
        const dx = pt.x - boatCur.x, dz = pt.z - boatCur.z;
        const d = Math.hypot(dx, dz);
        const step = Math.min(28, d);
        const mv = await featAct('boat_move', {
          x: boatCur.x + dx / d * step, z: boatCur.z + dz / d * step,
          rotY: Math.atan2(-dx, -dz), moving: true,
        });
        if (mv.data.dropped) { await sleep(60); i--; continue; }
        if (!mv.data.ok) break;
        boatCur = { x: mv.data.x, z: mv.data.z };
        await sleep(60);
      }
    }
    check('深海の渦まで航行できる',
      Math.hypot(boatCur.x - 425, boatCur.z - 475) <= 6,
      JSON.stringify(boatCur));
    await sleep(1100);
    const diveRes = await featAct('dive_abyss');
    check('深海の渦から深海へ潜れる',
      diveRes.data.ok && diveRes.data.abyss === true
      && Math.abs(diveRes.data.x - 550) < 3 && diveRes.data.z === 2410,
      JSON.stringify(diveRes.data));
    // 足場の南縁へ移動して南へ投げる
    for (const z of [2411.4, 2412.8, 2414.2, 2415.6, 2416.6]) {
      await featAct('move', { x: 550, z, rotY: Math.PI, moving: true });
      await sleep(260);
    }
    await featAct('move', { x: 550, z: 2416.6, rotY: Math.PI, moving: false });
    await featAct('profile', { level: 30 });
    const abyssCast = await featAct('cast', {
      rodId: 'admin', baitId: null, power: 100, rotY: Math.PI,
    });
    check('深海でキャストできる（天候効果なし）',
      abyssCast.data.ok && abyssCast.data.island === '__abyss'
      && abyssCast.data.water === 'abyss',
      JSON.stringify(abyssCast.data));
    await sleep(700);
    const abyssHook = await featAct('hook');
    check('深海でフッキングできる', abyssHook.data.hooked === true,
      JSON.stringify(abyssHook.data));
    await sleep(7200);
    const abyssReel = await featAct('reel_result', { success: true });
    const abyssFishNames = featWorld.abyss.fish.map((f) => f.name);
    check('深海魚が釣れる',
      abyssReel.data.caught === true
      && abyssFishNames.includes(abyssReel.data.fish.name),
      JSON.stringify(abyssReel.data).slice(0, 300));
    await sleep(1100);
    const surfaceRes = await featAct('surface', { boatId: 'jet' });
    check('深海から深海の渦へ浮上できる',
      surfaceRes.data.ok && Math.hypot(surfaceRes.data.x - 425, surfaceRes.data.z - 475) < 8,
      JSON.stringify(surfaceRes.data));
  } finally {
    featServer.kill();
  }

  // ---- 巨大魚イベント（管理者発生・船上キャスト・1人だけ・オート不可） ----
  const GIANT_PORT = PORT + 6;
  const GIANT_BASE = `http://127.0.0.1:${GIANT_PORT}`;
  const giantServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(GIANT_PORT),
      DISCORD_CLIENT_ID: '123456789012345678',
      DISCORD_CLIENT_SECRET: 'test-client-secret',
      TURSO_DATABASE_URL: 'libsql://example.invalid',
      TURSO_AUTH_TOKEN: 'test-turso-token',
      SESSION_SECRET: 'test-session-secret',
      FISHING_WALLET_STORE: 'memory',
      FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '400',
      FISHING_BOAT_SPEED_MULT: '20',
      FISHING_GIANT_CHANCE: '1', // 手動キャストで必ず巨大魚がかかる
      FISHING_GIANT_AUTO_MIN_MS: '3600000',
      FISHING_GIANT_AUTO_MAX_MS: '3600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(GIANT_BASE + '/api/health');
        if (res.ok) break;
      } catch (_) {}
      await sleep(100);
    }
    const giantCookie = (id, name) => {
      const payload = Buffer.from(JSON.stringify({
        id, name, exp: Date.now() + 900000,
      })).toString('base64url');
      const sig = crypto.createHmac('sha256', 'test-session-secret')
        .update(payload).digest().toString('base64url');
      return `fishing_session=${payload}.${sig}`;
    };
    const gCkAdmin = giantCookie('1113729501692698644', '巨大魚管理者');
    const gCkUser = giantCookie('6666729501692698647', '巨大魚一般');
    const gFetch = async (pathname, ck, opts = {}) => {
      const res = await fetch(GIANT_BASE + pathname, {
        ...opts,
        headers: { 'Content-Type': 'application/json', Cookie: ck, ...(opts.headers || {}) },
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const gPost = (pathname, ck, body) => gFetch(pathname, ck, {
      method: 'POST', body: JSON.stringify(body || {}),
    });
    const gPage = await (await fetch(GIANT_BASE + '/')).text();
    check('巨大魚イベントUI（HUD・コンパス・マップ・管理ボタン）が配信される',
      gPage.includes('id="gianthud"') && gPage.includes('id="compassgiant"')
      && gPage.includes('admingiantstartbtn')
      && gPage.includes('/api/admin/panel/giant-event')
      && gPage.includes('巨大魚イベント'));
    const gJoinAdmin = await gPost('/api/join', gCkAdmin, {});
    const gJoinUser = await gPost('/api/join', gCkUser, {});
    const gp = gJoinAdmin.data;
    check('巨大魚: 入室応答に giantEvent（未開催はnull）が入る',
      gp.ok === true && gp.giantEvent === null && gJoinUser.data.ok === true,
      JSON.stringify(gp).slice(0, 200));
    const gAct = (type, extra = {}) => gPost('/api/action', gCkAdmin, {
      playerId: gp.playerId, token: gp.token, type, ...extra,
    });
    const gSub = subscribe(gp, GIANT_BASE);
    await gSub.waitFor((e) => e.event === 'snapshot');
    const gNonAdmin = await gPost('/api/admin/panel/giant-event', gCkUser,
      { action: 'start' });
    check('巨大魚イベントは管理者以外発生できない（403）',
      gNonAdmin.status === 403, JSON.stringify(gNonAdmin));
    const gStart = await gPost('/api/admin/panel/giant-event', gCkAdmin,
      { action: 'start' });
    const gEv = gStart.data.giantEvent;
    const gAnnounce = await gSub.waitFor((e) => e.event === 'giant_event')
      .catch(() => null);
    const gWorld = await (await fetch(GIANT_BASE + '/api/world')).json();
    const gMinIslandDist = gEv ? Math.min(...gWorld.islands
      .filter((i) => !i.portal)
      .flatMap((i) => [
        { minX: i.ox - 52.8, maxX: i.ox + 52.8, minZ: i.oz - 5.4, maxZ: i.oz + 17.4 },
        { minX: i.ox - 101.7, maxX: i.ox + 101.7, minZ: i.oz + 9.3, maxZ: i.oz + 137.7 },
      ])
      .map((r) => Math.hypot(
        Math.max(r.minX - gEv.x, 0, gEv.x - r.maxX),
        Math.max(r.minZ - gEv.z, 0, gEv.z - r.maxZ)))) : 0;
    check('管理者が巨大魚イベントを発生でき、アナウンスが全員に届く',
      gStart.status === 200 && gEv && gEv.radius === 20
      && gEv.endsAt - gEv.startedAt >= 9 * 60 * 1000
      && gAnnounce && gAnnounce.data.message.includes('巨大魚')
      && gAnnounce.data.event.id === gEv.id,
      JSON.stringify({ gStart: gStart.data, gAnnounce: gAnnounce && gAnnounce.data }));
    check('巨大魚の出現場所は全島から離れた海（陸地矩形から60以上）',
      gMinIslandDist >= 59, JSON.stringify({ gEv, gMinIslandDist }));
    const gDup = await gPost('/api/admin/panel/giant-event', gCkAdmin,
      { action: 'start' });
    check('巨大魚イベントは同時に複数発生しない（409）', gDup.status === 409);

    // 船着き場まで歩いて出船し、巨大魚の場所まで行く
    // （スポーン位置によっては直線だと村の建物に引っかかるため桟橋中央経由）
    let gWalk = { x: gp.x, z: gp.z };
    for (const wp of [{ x: 0, z: 4.5 }, { x: 40.5, z: 4.5 }]) {
      for (let i = 0; i < 240; i++) {
        const dx = wp.x - gWalk.x, dz = wp.z - gWalk.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.15) break;
        const step = Math.min(1.7, d);
        const res = await gAct('move', {
          x: gWalk.x + (dx / d) * step, z: gWalk.z + (dz / d) * step,
          rotY: Math.atan2(-dx, -dz), moving: true, running: false,
        });
        gWalk = { x: res.data.x, z: res.data.z };
        await sleep(80);
      }
    }
    const gLaunch = await gAct('boat_launch', { boatId: 'jet' });
    let gCur = { x: gLaunch.data.x, z: gLaunch.data.z };
    // 巨大魚の場所まで島を避ける航路を格子BFSで作る（直線だと島に
    // 引っかかって進めない出現位置があるため）
    const gRoute = (() => {
      const rects = gWorld.islands.filter((i) => !i.portal).flatMap((i) => [
        { minX: i.ox - 70, maxX: i.ox + 70, minZ: i.oz - 25, maxZ: i.oz + 35 },
        { minX: i.ox - 120, maxX: i.ox + 120, minZ: i.oz - 10, maxZ: i.oz + 155 },
      ]);
      const STEP = 25, X0 = -900, Z0 = -1050, NX = 73, NZ = 73;
      const blocked = (gx, gz) => {
        const x = X0 + gx * STEP, z = Z0 + gz * STEP;
        return rects.some((r) => x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ);
      };
      const toGrid = (x, z) => [
        Math.max(0, Math.min(NX - 1, Math.round((x - X0) / STEP))),
        Math.max(0, Math.min(NZ - 1, Math.round((z - Z0) / STEP))),
      ];
      const [sx, sz] = toGrid(gCur.x, gCur.z);
      const [tx, tz] = toGrid(gEv.x, gEv.z);
      const prev = new Map([[`${sx},${sz}`, null]]);
      const queue = [[sx, sz]];
      while (queue.length) {
        const [cx, cz] = queue.shift();
        if (cx === tx && cz === tz) break;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const nx = cx + dx, nz = cz + dz;
          if (nx < 0 || nz < 0 || nx >= NX || nz >= NZ) continue;
          const key = `${nx},${nz}`;
          if (prev.has(key) || blocked(nx, nz)) continue;
          prev.set(key, `${cx},${cz}`);
          queue.push([nx, nz]);
        }
      }
      const pts = [];
      let key = `${tx},${tz}`;
      if (!prev.has(key)) return [{ x: gEv.x, z: gEv.z }];
      while (key) {
        const [gx, gz] = key.split(',').map(Number);
        pts.push({ x: X0 + gx * STEP, z: Z0 + gz * STEP });
        key = prev.get(key);
      }
      pts.reverse();
      return pts.filter((_, i) => i % 2 === 0).concat([{ x: gEv.x, z: gEv.z }]);
    })();
    let gStuck = 0, gDetour = 0;
    for (const wp of gRoute) {
      for (let i = 0; i < 120
          && Math.hypot(wp.x - gCur.x, wp.z - gCur.z) > 3; i++) {
        const dx = wp.x - gCur.x, dz = wp.z - gCur.z;
        const d = Math.hypot(dx, dz);
        const step = Math.min(28, d);
        // 島に引っかかったら横へ迂回する
        const side = gDetour > 0 ? 1 : 0;
        if (gDetour > 0) gDetour--;
        const mv = await gAct('boat_move', {
          x: gCur.x + dx / d * step - dz / d * step * side,
          z: gCur.z + dz / d * step + dx / d * step * side,
          rotY: Math.atan2(-dx, -dz), moving: true,
        });
        if (mv.data.dropped) { await sleep(60); i--; continue; }
        const moved = Math.hypot(mv.data.x - gCur.x, mv.data.z - gCur.z);
        gCur = { x: mv.data.x, z: mv.data.z };
        gStuck = moved < 1 ? gStuck + 1 : 0;
        if (gStuck >= 3) { gDetour = 5; gStuck = 0; }
        await sleep(60);
      }
    }
    check('船で巨大魚の半径内まで近づける',
      gLaunch.data.ok === true
      && Math.hypot(gEv.x - gCur.x, gEv.z - gCur.z) <= gEv.radius,
      JSON.stringify(gCur));

    // 手動キャスト（確率100%設定）→巨大魚がかかり、逃がしても継続
    const gCast1 = await gAct('cast', { rodId: 'wood', baitId: null, power: 50 });
    check('巨大魚の半径内では船上でもキャストできる',
      gCast1.status === 200 && gCast1.data.ok === true
      && gCast1.data.giant === true, JSON.stringify(gCast1.data));
    await sleep((gCast1.data.biteInMs || 0) + 80);
    const gHook1 = await gAct('hook');
    check('巨大魚がかかるとリールが重い（gainMult低下・シークレット）',
      gHook1.data.hooked === true && gHook1.data.giant === true
      && gHook1.data.tier === 6 && gHook1.data.gainMult < 1
      && gHook1.data.decayMult > 1,
      JSON.stringify(gHook1.data));
    const gEscape = await gAct('reel_result', { success: false });
    const gStateAfterEscape = await gFetch('/api/admin/panel/state', gCkAdmin);
    check('巨大魚に逃げられてもイベントは継続する',
      gEscape.data.caught === false
      && gStateAfterEscape.data.giantEvent
      && gStateAfterEscape.data.giantEvent.id === gEv.id,
      JSON.stringify(gStateAfterEscape.data.giantEvent));

    // オート釣りでは巨大魚は釣れず小魚のみ
    await gPost('/api/admin/panel/auto-grant', gCkAdmin,
      { playerId: gp.playerId, granted: true });
    await sleep(900); // キャストのレート制限（800ms）を避ける
    const gAutoCast = await gAct('cast', {
      rodId: 'wood', baitId: null, power: 50, auto: true,
    });
    await sleep((gAutoCast.data.biteInMs || 0) + 80);
    const gAutoHook = await gAct('hook');
    await sleep((gAutoHook.data.minReelMs || 0) + 150);
    const gAutoReel = await gAct('reel_result', { success: true });
    const gStateAfterAuto = await gFetch('/api/admin/panel/state', gCkAdmin);
    check('オート釣りでは巨大魚は釣れず小魚のみ・イベント継続',
      gAutoCast.data.ok === true && gAutoHook.data.giant !== true
      && gAutoReel.data.caught === true
      && !gAutoReel.data.fish.giant
      && ['コモン', 'アンコモン', 'レア'].includes(gAutoReel.data.fish.rarity)
      && gStateAfterAuto.data.giantEvent !== null,
      JSON.stringify(gAutoReel.data).slice(0, 300));

    // 手動で釣り上げると終了し、名前がアナウンスされる（1人だけ）
    await sleep(900);
    const gCast2 = await gAct('cast', { rodId: 'wood', baitId: null, power: 50 });
    await sleep((gCast2.data.biteInMs || 0) + 80);
    const gHook2 = await gAct('hook');
    await sleep((gHook2.data.minReelMs || 0) + 200);
    const gReel2 = await gAct('reel_result', { success: true });
    const gEnd = await gSub.waitFor((e) => e.event === 'giant_event_end')
      .catch(() => null);
    const gFish = gReel2.data.fish || {};
    check('巨大魚を釣り上げるとトロフィー魚がバッグに入る',
      gReel2.data.caught === true && gFish.giant === true
      && gFish.name === '大海原のヌシ' && gFish.bagged === true
      && gFish.price >= 28000 && gFish.price <= 64000
      && gFish.xp >= 1500 && gFish.size >= 600,
      JSON.stringify(gFish));
    check('釣り上げでイベント終了し、釣った人の名前がアナウンスされる',
      gEnd && gEnd.data.reason === 'caught'
      && gEnd.data.message.includes('巨大魚管理者'),
      JSON.stringify(gEnd && gEnd.data));
    const gCastAfter = await gAct('cast', { rodId: 'wood', baitId: null, power: 50 });
    check('イベント終了後は船上キャストが再び拒否される',
      gCastAfter.status === 409, JSON.stringify(gCastAfter));
    gSub.close();
  } finally {
    giantServer.kill();
  }

  // ---- 巨大魚イベント: 自動開催と時間切れ（短い間隔・短い持続の別サーバー） ----
  const GAUTO_PORT = PORT + 7;
  const GAUTO_BASE = `http://127.0.0.1:${GAUTO_PORT}`;
  const gAutoServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(GAUTO_PORT),
      FISHING_GIANT_AUTO_MIN_MS: '300',
      FISHING_GIANT_AUTO_MAX_MS: '300',
      FISHING_GIANT_DURATION_MS: '1500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(GAUTO_BASE + '/api/health');
        if (res.ok) break;
      } catch (_) {}
      await sleep(100);
    }
    const gaJoin = await fetch(GAUTO_BASE + '/api/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '自動開催テスト' }),
    }).then((r) => r.json());
    const gaSub = subscribe(gaJoin, GAUTO_BASE);
    const gaStart = await gaSub.waitFor(
      (e) => e.event === 'giant_event' && e.data.event.auto === true, 6000)
      .catch(() => null);
    check('プレイ中プレイヤーがいると巨大魚イベントが自動開催される',
      !!gaStart, JSON.stringify(gaStart && gaStart.data));
    const gaEnd = await gaSub.waitFor(
      (e) => e.event === 'giant_event_end' && e.data.reason === 'timeout', 8000)
      .catch(() => null);
    check('時間切れで巨大魚が消えて終了アナウンスが届く',
      !!gaEnd && gaEnd.data.message.includes('消えてしまった'),
      JSON.stringify(gaEnd && gaEnd.data));
    gaSub.close();
  } finally {
    gAutoServer.kill();
  }

  // ---- 幽霊プレイヤーの掃除（短いタイムアウトの別サーバー） ----
  // タブを閉じた（SSE切断＋heartbeat停止）／半開き接続（SSEは開いたまま
  // heartbeat停止）のプレイヤーが、速やかにleave配信で消えることを確認する。
  const GHOST_PORT = PORT + 4;
  const GHOST_BASE = `http://127.0.0.1:${GHOST_PORT}`;
  const ghostServer = spawn('node', ['server.js'], {
    cwd: root,
    env: {
      ...guestEnv, PORT: String(GHOST_PORT),
      FISHING_IDLE_NO_SSE_MS: '1200',
      FISHING_IDLE_SSE_MS: '2500',
      FISHING_SWEEP_MS: '250',
      FISHING_SSE_PING_MS: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const gpost = async (pathname, body) => {
    const res = await fetch(GHOST_BASE + pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  let observerBeat = null;
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(GHOST_BASE + '/api/health');
        if (res.ok) break;
      } catch (_) {}
      await sleep(100);
    }
    const observer = (await gpost('/api/join', { name: '観察者' })).data;
    const ghost1 = (await gpost('/api/join', { name: '幽霊1' })).data;
    const subObs = subscribe(observer, GHOST_BASE);
    const subGhost1 = subscribe(ghost1, GHOST_BASE);
    // 観察者はheartbeatを送り続けて掃除されないようにする
    observerBeat = setInterval(() => {
      gpost('/api/action', {
        playerId: observer.playerId, token: observer.token, type: 'heartbeat',
      }).catch(() => {});
    }, 400);
    const snap = await subObs.waitFor((e) => e.event === 'snapshot');
    check('幽霊テスト: snapshotに両者がいる',
      snap.data.players.some((p) => p.id === ghost1.playerId));
    await subObs.waitFor((e) => e.event === 'ping', 3000).catch(() => null);
    check('SSE pingイベントが届く（無音検知用）',
      subObs.events.some((e) => e.event === 'ping'));

    // タブを閉じた想定：SSE切断＋heartbeatなし → 約1.2秒で掃除されleave配信
    const t0 = Date.now();
    subGhost1.close();
    const leaveGhost1 = await subObs.waitFor(
      (e) => e.event === 'leave' && e.data.id === ghost1.playerId, 6000)
      .catch(() => null);
    check('SSE切断＋無応答のプレイヤーは速やかに掃除されleaveが届く',
      !!leaveGhost1 && Date.now() - t0 < 4000,
      JSON.stringify(leaveGhost1 && leaveGhost1.data));

    // heartbeat照合用ID一覧：掃除済み幽霊は含まれず、観察者は含まれる
    const beat = await gpost('/api/action', {
      playerId: observer.playerId, token: observer.token, type: 'heartbeat',
    });
    check('heartbeat応答のID一覧に幽霊が含まれない',
      beat.data.ok === true && Array.isArray(beat.data.ids)
      && beat.data.ids.includes(observer.playerId)
      && !beat.data.ids.includes(ghost1.playerId),
      JSON.stringify(beat.data));

    // 半開き接続の想定：SSEは開いたままheartbeatなし → 約2.5秒で掃除
    const ghost2 = (await gpost('/api/join', { name: '幽霊2' })).data;
    const subGhost2 = subscribe(ghost2, GHOST_BASE);
    const t1 = Date.now();
    const leaveGhost2 = await subObs.waitFor(
      (e) => e.event === 'leave' && e.data.id === ghost2.playerId, 8000)
      .catch(() => null);
    check('SSE半開き＋無応答のプレイヤーも掃除されleaveが届く',
      !!leaveGhost2 && Date.now() - t1 < 6000,
      JSON.stringify(leaveGhost2 && leaveGhost2.data));
    subGhost2.close();
    subObs.close();
  } finally {
    if (observerBeat) clearInterval(observerBeat);
    ghostServer.kill();
  }
} catch (err) {
  fail++;
  console.log('FAIL 例外', err.message);
  console.log(serverLog);
} finally {
  server.kill();
}

console.log(`\n結果: PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
