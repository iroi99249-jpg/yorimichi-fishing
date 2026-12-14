// スモークテスト: サーバーをテストポートで起動し、2人入室→移動→釣り一連→チャット/スタンプ→health を検証
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn('node', ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), FISHING_BITE_MIN_MS: '300', FISHING_BITE_MAX_MS: '500' },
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
function subscribe(player) {
  const events = [];
  const waiters = [];
  const ctrl = new AbortController();
  (async () => {
    try {
      const res = await fetch(
        `${BASE}/api/events?playerId=${player.playerId}&token=${player.token}`,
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
  })();
  return {
    events,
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

  // 2人入室
  const a = (await post('/api/join', { name: 'テストA' })).data;
  const b = (await post('/api/join', { name: 'テストB<script>' })).data;
  check('A入室', a.ok && a.playerId && a.token && a.color);
  check('B入室＋名前サニタイズ', b.ok && !b.name.includes('<'), b.name);
  const subA = subscribe(a);
  const subB = subscribe(b);
  const snap = await subB.waitFor((e) => e.event === 'snapshot');
  check('SSE snapshot（2人）', snap.data.players.length === 2 && snap.data.count === 2);

  const act = (p, type, extra = {}) =>
    post('/api/action', { playerId: p.playerId, token: p.token, type, ...extra });

  // 移動（BがAの移動を受信）
  const moveRes = await act(a, 'move', { x: a.x + 2 });
  check('移動受付', moveRes.data.ok === true);
  const moveEv = await subB.waitFor((e) => e.event === 'move' && e.data.id === a.playerId);
  check('移動が他者に配信', Math.abs(moveEv.data.x - moveRes.data.x) < 0.01);

  // 不正トークン拒否
  const bad = await post('/api/action', { playerId: a.playerId, token: 'wrong', type: 'cast' });
  check('不正トークン拒否', bad.status === 401);

  // 早合わせで逃げる
  await act(b, 'cast');
  const early = await act(b, 'hook');
  check('早合わせは逃げ', early.data.hooked === false && early.data.reason === 'early');
  await sleep(150);

  // Aがキャスト→アタリ→フッキング→リール成功
  const cast = await act(a, 'cast');
  check('キャスト受付＋ウキ位置', cast.data.ok && cast.data.bobber && cast.data.bobber.z < 0);
  check('魚は秘匿（応答に含まれない）', !('fish' in cast.data));
  const biteEv = await subA.waitFor((e) => e.event === 'bite' && e.data.id === a.playerId);
  check('アタリ通知', !!biteEv);
  const hook = await act(a, 'hook');
  check('フッキング成功＋強さ提示', hook.data.hooked === true && hook.data.minReelMs > 0,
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
  const expectPrice = Math.max(1, Math.round(f.value * f.sizeFactor * f.variantMult));
  check('価格計算が式通り', f.price === expectPrice, `${f.price} vs ${expectPrice}`);

  // チャットとスタンプ
  await act(a, 'chat', { text: '釣れた！<b>テスト</b>' });
  const chatEv = await subB.waitFor((e) => e.event === 'chat' && e.data.id === a.playerId);
  check('チャット配信＋サニタイズ', chatEv.data.text.includes('釣れた') && !chatEv.data.text.includes('<'));
  await act(b, 'stamp', { stamp: '🎉' });
  const stampEv = await subA.waitFor((e) => e.event === 'stamp' && e.data.id === b.playerId);
  check('スタンプ配信', stampEv.data.stamp === '🎉');
  const badStamp = await act(b, 'stamp', { stamp: '💣' });
  check('不正スタンプ拒否', badStamp.status === 400 || badStamp.status === 429);

  // 退室
  await act(b, 'leave');
  const leaveEv = await subA.waitFor((e) => e.event === 'leave' && e.data.id === b.playerId);
  check('退室通知', leaveEv.data.count === 1);

  const health2 = await (await fetch(BASE + '/api/health')).json();
  check('health人数', health2.players === 1, JSON.stringify(health2));

  subA.close(); subB.close();
} catch (err) {
  fail++;
  console.log('FAIL 例外', err.message);
  console.log(serverLog);
} finally {
  server.kill();
}

console.log(`\n結果: PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
