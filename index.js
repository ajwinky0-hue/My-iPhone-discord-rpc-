const express = require('express');
const WebSocket = require('ws');

const app = express();
app.use(express.json());

const {
  CLIENT_ID,
  CLIENT_SECRET,
  API_SECRET,
  RENDER_EXTERNAL_URL,
  RA_USER,
  RA_API_KEY
} = process.env;

const REDIRECT_URI = `${RENDER_EXTERNAL_URL}/callback`;

let accessToken = null;
let gatewayWs = null;
let heartbeatTimer = null;
let seq = null;
let currentActivity = null;

// Track Shortcut vs. RetroAchievements state
let shortcutActivity = null;
let isRaActive = false;
let lastRaKey = '';
let raStartTimestamp = null;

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
  const scope = encodeURIComponent('identify sdk.social_layer_presence');
  const redirect = encodeURIComponent(REDIRECT_URI);
  const path = ['https://discord.com', 'oauth2', 'authorize'].join('/');
  res.redirect(`${path}?client_id=${CLIENT_ID}&response_type=code&redirect_uri=${redirect}&scope=${scope}`);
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

  const tokenUrl = ['https://discord.com', 'api', 'oauth2', 'token'].join('/');
  const tokenRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params
  });

  const data = await tokenRes.json();
  if (!data.access_token) return res.status(400).json(data);

  accessToken = data.access_token;
  connectGateway();
  res.send('<h3>Success!</h3><p>Discord Rich Presence is linked. You can close this tab and run your iOS Shortcuts.</p>');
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

  gatewayWs.on('close', (code, reason) => {
    console.log('Gateway closed:', code, reason.toString());
    clearInterval(heartbeatTimer);
    if (accessToken) setTimeout(connectGateway, 5000);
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
    const url = `https://retroachievements.org{encodeURIComponent(RA_USER)}&y=${encodeURIComponent(RA_API_KEY)}&g=1&a=0`;
    const res = await fetch(url);
    if (!res.ok) return;

    const data = await res.json();

    if (data.Status === 'Online' && data.LastGame) {
      const gameTitle = data.LastGame.Title || 'RetroAchievements';
      const richMsg = data.RichPresenceMsg || `Playing ${gameTitle}`;
      const consoleName = data.LastGame.ConsoleName || 'Retro';

      // Keep original session start time while playing the same game
      if (!isRaActive || !lastRaKey.startsWith(`${gameTitle}|`)) {
        raStartTimestamp = Date.now();
      }

      isRaActive = true;
      const currentKey = `${gameTitle}|${richMsg}`;
      if (currentKey === lastRaKey) return;
      lastRaKey = currentKey;

      // Sanitize console name to match optional Discord Developer Portal art asset keys (e.g., "gba", "snes")
      const assetKey = consoleName.toLowerCase().replace(/[^a-z0-9]/g, '');

      const activity = {
        name: 'my iPhone',
        application_id: CLIENT_ID,
        type: 0,
        details: gameTitle,
        state: richMsg,
        timestamps: { start: raStartTimestamp },
        assets: {
          large_image: assetKey,
          large_text: `${gameTitle} (${consoleName})`
        }
      };

      sendPresence(activity);
      return;
    }

    // Session ended on RetroAchievements -> restore Shortcut activity or clear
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

  // Only push immediately if RetroAchievements isn't currently active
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
app.listen(PORT, () => console.log(`Listening on port ${PORT}`));
