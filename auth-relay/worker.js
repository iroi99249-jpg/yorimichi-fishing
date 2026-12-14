// yorimichi-fishing-auth: Discordログイン用の中継Worker。
//
// Renderの共有IPがDiscordのレート制限（429）を受けることがあるため、
// トークン交換とユーザー情報取得だけをCloudflare経由で行う。
// 釣りサーバー（Render）→ このWorker → Discord、という経路になる。
//
// 必要な環境変数（Cloudflareダッシュボードで登録。コードには書かない）:
//   DISCORD_CLIENT_ID     DiscordアプリのClient ID（変数でもシークレットでも可）
//   DISCORD_CLIENT_SECRET DiscordアプリのClient Secret（シークレットとして登録）
//
// 呼び出し元認証: ヘッダ x-relay-key に SHA-256 hex(DISCORD_CLIENT_SECRET) を
// 送ってもらい、Worker側で計算した値と定数時間比較する。
// 新しい共有秘密を作らず、Client Secretを知る釣りサーバーだけが使える。
// 秘密情報はログ・レスポンスに出さない。

const DISCORD_UA = 'DiscordBot (https://yorimichi-fishing.onrender.com, 1.0)';

function jsonResponse(status, obj, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    },
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 文字列同士を定数時間で比較する（長さの違いも結果に折り込む）
function timingSafeEqualStr(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i % Math.max(a.length, 1)) || 0)
      ^ (b.charCodeAt(i % Math.max(b.length, 1)) || 0);
  }
  return diff === 0;
}

// x-relay-key を検証する。戻り値: 'ok' | 'unauthorized' | 'not-configured'
async function verifyRelayKey(request, env) {
  const provided = request.headers.get('x-relay-key') || '';
  if (!provided) return 'unauthorized';
  if (!env.DISCORD_CLIENT_SECRET) return 'not-configured';
  const expected = await sha256Hex(env.DISCORD_CLIENT_SECRET);
  // 提示値もハッシュ化してから比較し、長さの違いで早期終了しない
  const [providedHash, expectedHash] = await Promise.all([
    sha256Hex(provided), sha256Hex(expected),
  ]);
  return timingSafeEqualStr(providedHash, expectedHash) ? 'ok' : 'unauthorized';
}

// Discordの応答（ステータスとJSON）をそのまま返す。retry-afterも引き継ぐ
async function passthrough(discordRes) {
  const body = await discordRes.text();
  const headers = {};
  const retryAfter = discordRes.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  return new Response(body, {
    status: discordRes.status,
    headers: {
      'Content-Type': discordRes.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/') {
      return jsonResponse(200, { ok: true, service: 'yorimichi-fishing-auth' });
    }

    if (request.method === 'POST' && (url.pathname === '/token' || url.pathname === '/me')) {
      const verdict = await verifyRelayKey(request, env);
      if (verdict === 'unauthorized') return jsonResponse(401, { ok: false, error: 'unauthorized' });
      if (verdict === 'not-configured' || !env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) {
        return jsonResponse(500, { ok: false, error: 'not configured' });
      }

      let body = null;
      try { body = await request.json(); } catch (_) { /* 下で400 */ }
      if (!body || typeof body !== 'object') {
        return jsonResponse(400, { ok: false, error: 'bad request' });
      }

      try {
        if (url.pathname === '/token') {
          const code = typeof body.code === 'string' ? body.code : '';
          const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
          if (!code || !redirectUri) return jsonResponse(400, { ok: false, error: 'bad request' });
          const discordRes = await fetch('https://discord.com/api/v10/oauth2/token', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': DISCORD_UA,
            },
            body: new URLSearchParams({
              client_id: env.DISCORD_CLIENT_ID,
              client_secret: env.DISCORD_CLIENT_SECRET,
              grant_type: 'authorization_code',
              code,
              redirect_uri: redirectUri,
            }).toString(),
          });
          return passthrough(discordRes);
        }

        // /me
        const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
        if (!accessToken) return jsonResponse(400, { ok: false, error: 'bad request' });
        const discordRes = await fetch('https://discord.com/api/v10/users/@me', {
          headers: {
            Authorization: 'Bearer ' + accessToken,
            'User-Agent': DISCORD_UA,
          },
        });
        return passthrough(discordRes);
      } catch (_) {
        return jsonResponse(502, { ok: false, error: 'upstream error' });
      }
    }

    return jsonResponse(404, { ok: false, error: 'not found' });
  },
};
