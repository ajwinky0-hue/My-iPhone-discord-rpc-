const express = require('express');
const WebSocket = require('ws');
const https = require('https');

const app = express();
app.use(express.json());

const {
  CLIENT_ID,
  CLIENT_SECRET,
  API_SECRET,
  RENDER_EXTERNAL_URL,
  RA_USER,
  RA_API_KEY,
  DISCORD_REFRESH_TOKEN,
  RENDER_API_KEY,
  RENDER_SERVICE_ID
} = process.env;

const REDIRECT_URI = `${RENDER_EXTERNAL_URL}/callback`;

let accessToken = null;
let currentRefreshToken = DISCORD_REFRESH_TOKEN || null;
let gatewayWs = null;
let heartbeatTimer = null;
let seq = null;
let currentActivity = null;

// Track Shortcut vs. RetroAchievements state
let shortcutActivity = null;
let isRaActive = false;
let lastRaKey = '';
let raStartTimestamp = null;

// Helper to build full URLs safely
function buildUrl(host, pathSegments, searchParamsObj) {
  const url = new URL(`https://${host}`);
  url.pathname = '/' + pathSegments.join('/');
  if (searchParamsObj) {
    Object.entries(searchParamsObj).forEach(([k, v]) => {
      url.searchParams.set(k, v);
    });
  }
  return url.toString();
}

// Helper: HTTPS GET over IPv4
function httpsGetJson(urlString) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlString,
      {
        family: 4,
        timeout: 10000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; DiscordRPCBridge/1.0)',
          'Accept': 'application/json'
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 150)}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error(`Invalid JSON: ${body.slice(0, 150)}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out after 10s'));
    });
    req.on('error', reject);
  });
}

// Save rotated/new refresh_token directly into Render Environment Variables
async function saveRefreshTokenToRender(newRefreshToken) {
  if (!RENDER_API_KEY || !RENDER_SERVICE_ID || !newRefreshToken) return;

  try {
    const endpoint = buildUrl('https://render.com', [
      'v1',
      'services',
      RENDER_SERVICE_ID,
      'env-vars',
      'DISCORD_REFRESH_TOKEN'
    ]);

    const res = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${RENDER_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({ value: newRefreshToken })
    });

    if (res.ok) {
      console.log('Saved updated DISCORD_REFRESH_TOKEN to Render.');
    } else {
      const errText = await res.text();
      console.error('Failed to update Render env var:', res.status, errText);
    }
  } catch (err) {
    console.error('Render API error:', err.message);
  }
}

// Exchange a refresh_token for a new access_token on boot or token expiry
async function refreshAccessToken() {
  if (!currentRefreshToken) return false;

  try {
    const params = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: currentRefreshToken
    });

    const tokenUrl = buildUrl('discord.com', ['api', 'oauth2', 'token']);
    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params
    });

    const data = await tokenRes.json();
    if (!data.access_token) {
      console.error('Failed to refresh Discord token:', data);
      return false;
    }

    accessToken = data.access_token;
    if (data.refresh_token && data.refresh_token !== currentRefreshToken) {
      currentRefreshToken = data.refresh_token;
      await saveRefreshTokenToRender(currentRefreshToken);
    }

    console.log('Successfully refreshed Discord access token.');
    return true;
  } catch (err) {
    console.error('Token refresh error:', err.message);
    return false;
  }
}

// 1. Health check & login link
app.get('/', (req, res) => {
  if (!accessToken) {
    return res.send(`<h3>Not connected to Discord</h3><a href="/login">Click here to authorize Discord</a>`);
  }
  const activeText = currentActivity
    ? `${currentActivity.details} (${currentActivity.state || 'Active'})`
    : 'None';
  res.send(`<h3>Connected to Discord!</h3><p>Active game: ${activeText}</p>`);
});

// 2. Discord OAuth2 Login
app.get('/login', (req, res) => {
  const authUrl = buildUrl('discord.com', ['oauth2', 'authorize'], {
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: 'identify sdk.social_layer_presence'
  });
  res.redirect(authUrl);
});

// 3. OAuth2 Callback
app.get('/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).send('Missing code');

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI
  });

  const tokenUrl = buildUrl('discord.com', ['api', 'oauth2', 'token']);
  const tokenRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params
  });

  const data = await tokenRes.json();
  if (!data.access_token) return res.status(400).json(data);

  accessToken = data.access_token;
  currentRefreshToken = data.refresh_token;
  await saveRefreshTokenToRender(currentRefreshToken);
  connectGateway();

  res.send('<h3>Success!</h3><p>Discord Rich Presence is linked and your refresh token was automatically saved to Render.</p>');
});

// 4. Maintain Discord Gateway WebSocket
function connectGateway() {
  if (gatewayWs) gatewayWs.close();
  gatewayWs = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');

  gatewayWs.on('message', (raw) => {
    const payload = JSON.parse(raw);
    if (payload.s) seq = payload.s;

    if (payload.op === 10) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (gatewayWs.readyState === WebSocket.OPEN) {
          gatewayWs.send(JSON.stringify({ op: 1, d: seq }));
        }
      }, payload.d.heartbeat_interval);

      gatewayWs.send(JSON.stringify({
        op: 2,
        d: {
          token: `Bearer ${accessToken}`,
          intents: 0,
          properties: { os: 'iOS', browser: 'Discord iOS', device: 'iPhone' }
        }
      }));
    }

    if (payload.t === 'READY') {
      console.log('Discord Gateway READY as:', payload.d.user.username);
      if (currentActivity) sendPresence(currentActivity);
    }
  });

  gatewayWs.on('close', async (code, reason) => {
    console.log('Gateway closed:', code, reason.toString());
    clearInterval(heartbeatTimer);

    if (code === 4004 && currentRefreshToken) {
      const ok = await refreshAccessToken();
      if (ok) return connectGateway();
    } else if (accessToken) {
      setTimeout(connectGateway, 5000);
    }
  });
}

function sendPresence(activity) {
  currentActivity = activity;
  if (gatewayWs && gatewayWs.readyState === WebSocket.OPEN) {
    console.log('Sending presence:', JSON.stringify(activity));
    gatewayWs.send(JSON.stringify({
      op: 3,
      d: {
        since: activity ? Date.now() : null,
        activities: activity ? [activity] : [],
        status: 'online',
        afk: false
      }
    }));
  } else {
    console.log('Gateway not open! State:', gatewayWs ? gatewayWs.readyState : 'null');
  }
}

// 5. RetroAchievements Poller (Runs every 30 seconds)
async function syncRetroAchievements() {
  if (!RA_USER || !RA_API_KEY) return;

  try {
    const raUrl = buildUrl('retroachievements.org', ['API', 'API_GetUserSummary.php'], {
      u: RA_USER.trim(),
      y: RA_API_KEY.trim(),
      g: '1',
      a: '0'
    });

    const data = await httpsGetJson(raUrl);

    if (data.Status === 'Online' && data.LastGame) {
      const gameTitle = data.LastGame.Title || 'RetroAchievements';
      const richMsg = data.RichPresenceMsg || `Playing ${gameTitle}`;
      const consoleName = data.LastGame.ConsoleName || 'Retro';

      if (!isRaActive || !lastRaKey.startsWith(`${gameTitle}|`)) {
        raStartTimestamp = Date.now();
      }

      isRaActive = true;
      const currentKey = `${gameTitle}|${richMsg}`;
      if (currentKey === lastRaKey) return;
      lastRaKey = currentKey;

      const activity = {
        name: 'my iPhone',
        application_id: CLIENT_ID,
        type: 0,
        details: gameTitle,
        state: richMsg,
        timestamps: { start: raStartTimestamp },
        assets: {
          large_text: `${gameTitle} (${consoleName})`
        }
      };

      sendPresence(activity);
      return;
    }

    if (isRaActive) {
      isRaActive = false;
      lastRaKey = '';
      raStartTimestamp = null;
      sendPresence(shortcutActivity);
    }
  } catch (err) {
    console.error('RA Sync Error:', err.message);
  }
}

setInterval(syncRetroAchievements, 30 * 1000);

// Middleware to verify your Apple Shortcut secret
function checkAuth(req, res, next) {
  if (req.headers.authorization !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// 6. Endpoint triggered when opening a game on iOS
app.post('/start', checkAuth, (req, res) => {
  const game = req.body.game || 'an iOS Game';

  const activity = {
    name: 'my iPhone',
    application_id: CLIENT_ID,
    type: 0,
    details: `Playing ${game}`,
    state: 'On iOS',
    timestamps: { start: Date.now() }
  };

  if (req.body.image) {
    activity.assets = { large_image: req.body.image };
  }

  shortcutActivity = activity;

  if (!isRaActive) {
    sendPresence(activity);
  }

  res.json({ status: 'started', game });
});

// 7. Endpoint triggered when closing a game on iOS
app.post('/stop', checkAuth, (req, res) => {
shortcutActivity = null;
if (!isRaActive) {
sendPresence(null);
}
res.json({ status: 'stopped' });
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
console.log(Listening on port ${PORT});
if (currentRefreshToken) {
const ok = await refreshAccessToken();
if (ok) connectGateway();
}
});