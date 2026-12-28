const express = require('express');
const { WebSocketServer } = require('ws');
const giftMap = require('./giftMap.json');

const app = express();
const PORT = process.env.PORT || 10000;

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

const wss = new WebSocketServer({ server });

app.use(express.static('public'));
app.use('/videos', express.static('videos'));

let tiktokConnection = null;
let currentUsername = '';
let isManualDisconnect = false;
let reconnectTimer = null;
let isConnecting = false;

// 100 \u0642\u0644\u0628 = \u0636\u062d\u0643
const HEART_GIFT_NAMES = ['Heart', 'Heart Me', 'Finger Heart', '\u0642\u0644\u0628'];
const HEART_THRESHOLD = 100;
let heartCounter = 0;

// 1000 \u0639\u0645\u0644\u0629 \u0623\u0648 \u0623\u0643\u062b\u0631 = \u063a\u0646\u0627\u0621 \u0628\u0627\u0633\u0645 \u0627\u0644\u062f\u0627\u0639\u0645
const SING_THRESHOLD = 1000;
const userDiamondCounter = new Map();
const userCombo = new Map();
const plays = new Map();

let ConnectionClass = null;

async function loadTikTokLibrary() {
  if (ConnectionClass) return ConnectionClass;

  const mod = await import('tiktok-live-connector');

  if (mod.RoomIdRouteConfig) {
    mod.RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
  }

  ConnectionClass =
    mod.TikTokLiveConnection ||
    mod.WebcastPushConnection ||
    (mod.default && (mod.default.TikTokLiveConnection || mod.default.WebcastPushConnection));

  if (!ConnectionClass) {
    throw new Error('\u0644\u0645 \u064a\u062a\u0645 \u0627\u0644\u0639\u062b\u0648\u0631 \u0639\u0644\u0649 \u0643\u0644\u0627\u0633 \u0627\u0644\u0627\u062a\u0635\u0627\u0644 \u062f\u0627\u062e\u0644 \u0627\u0644\u0645\u0643\u062a\u0628\u0629');
  }
  return ConnectionClass;
}

function broadcast(data) {
  wss.clients.forEach(client => {
    if (client.readyState === 1) {
      client.send(JSON.stringify(data));
    }
  });
}

function handleGift(data) {
  const giftObj = data.gift || {};
  const userObj = data.user || {};
  const giftDetails = data.giftDetails || {};

  const giftName = (
    data.giftName ||
    giftObj.name ||
    giftDetails.giftName ||
    ''
  ).trim();

  const uniqueId = userObj.uniqueId || data.uniqueId || '';
  const user = uniqueId || 'supporter';

  const nickname =
    userObj.nickname ||
    data.nickname ||
    uniqueId ||
    '\u0627\u0644\u062f\u0627\u0639\u0645 \u0627\u0644\u063a\u0627\u0644\u064a';

  const repeatCount = data.repeatCount || 1;
  const diamonds =
    data.diamondCount ||
    giftObj.diamondCount ||
    giftDetails.diamondCount ||
    0;

  const prevRepeat = userCombo.get(user) || 0;
  let delta = repeatCount - prevRepeat;
  if (delta <= 0) delta = 1;
  userCombo.set(user, repeatCount);

  // 1) \u0647\u062f\u064a\u0629 \u0627\u0644\u0642\u0644\u0628: \u062a\u062c\u0645\u064a\u0639 \u062d\u062a\u0649 100 -> laugh.mp4
  if (HEART_GIFT_NAMES.some(n => giftName.toLowerCase() === n.toLowerCase())) {
    heartCounter += delta;
    console.log(`Heart count: ${heartCounter}/${HEART_THRESHOLD}`);

    if (heartCounter >= HEART_THRESHOLD) {
      heartCounter = 0;
      userCombo.clear();
      broadcast({ type: 'gift', gift: 'Heart x100', video: 'laugh.mp4', value: 100 });
    }

    if (data.repeatEnd) userCombo.delete(user);
    return;
  }

  // 2) \u0623\u064a \u0647\u062f\u064a\u0629 \u0628\u0642\u064a\u0645\u0629 1000 \u0639\u0645\u0644\u0629 \u0623\u0648 \u0623\u0643\u062b\u0631 -> sing.mp4 \u0628\u0627\u0633\u0645\u0647
  const prevTotal = userDiamondCounter.get(user) || 0;
  const newTotal = prevTotal + (diamonds * delta);
  const comboValue = diamonds * repeatCount;

  if (comboValue >= SING_THRESHOLD || newTotal >= SING_THRESHOLD) {
    userDiamondCounter.delete(user);
    userCombo.delete(user);
    console.log(`SING triggered by supporter: ${nickname} (@${uniqueId})`);

    broadcast({
      type: 'sing',
      gift: giftName,
      video: 'sing.mp4',
      value: Math.max(comboValue, SING_THRESHOLD),
      username: uniqueId,
      nickname: nickname
    });
    return;
  } else if (newTotal > 0) {
    userDiamondCounter.set(user, newTotal);
  }

  if (data.repeatEnd) userCombo.delete(user);

  // 3) \u0628\u0627\u0642\u064a \u0627\u0644\u0647\u062f\u0627\u064a\u0627 \u0645\u0646 giftMap
  const matchedKey = Object.keys(giftMap).find(
    k => k.toLowerCase() === giftName.toLowerCase()
  );
  if (matchedKey) {
    // \u062d\u062f \u0623\u0642\u0635\u0649 10 \u0645\u0631\u0627\u062a \u0644\u0644\u0633\u0644\u0633\u0644\u0629 \u0627\u0644\u0648\u0627\u062d\u062f\u0629
    const key = user + ':' + matchedKey;
    let prev = plays.get(key) || 0;
    if (repeatCount < prev || (repeatCount === prev && !data.repeatEnd)) prev = 0;
    plays.set(key, repeatCount);
    if (data.repeatEnd) plays.delete(key);
    const times = Math.min(repeatCount, 10) - Math.min(prev, 10);
    for (let i = 0; i < times; i++) {
      broadcast({ type: 'gift', gift: giftName, video: giftMap[matchedKey], value: diamonds });
    }
  }
}

// \u0645\u0631\u062d\u0628\u0627 = \u064a\u0623\u0634\u0631 \u0628\u0625\u064a\u062f\u0647
let lastWave = 0;

function handleChat(data) {
  const text = (data.comment || data.content || '').toLowerCase();
  if (!['\u0645\u0631\u062d\u0628\u0627', '\u0645\u0631\u062d\u0628\u062a\u064a\u0646', 'hello'].some(w => text.includes(w))) return;

  // \u0645\u0631\u0629 \u0643\u0644 15 \u062b\u0627\u0646\u064a\u0629 \u062d\u062a\u0649 \u0645\u0627 \u064a\u062a\u0643\u062f\u0633\u0648\u0627 \u0627\u0644\u0641\u064a\u062f\u064a\u0648\u0647\u0627\u062a
  if (Date.now() - lastWave < 15000) return;
  lastWave = Date.now();

  const u = data.user || {};
  const name = u.nickname || data.nickname || u.uniqueId || data.uniqueId || '';
  broadcast({ type: 'gift', video: 'wave.mp4', greet: name });
}

function scheduleReconnect(username) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (isManualDisconnect || !username) return;

  reconnectTimer = setTimeout(() => {
    if (!isManualDisconnect && username) {
      console.log(`Auto-reconnecting to @${username}...`);
      connectToTikTok(username, true);
    }
  }, 5000);
}

async function connectToTikTok(rawUsername, isAutoRetry = false) {
  const username = (rawUsername || '').trim().replace(/^@/, '');
  if (!username) {
    broadcast({ type: 'status', connected: false, message: '\u0627\u0643\u062a\u0628\u064a \u0627\u0633\u0645 \u0627\u0644\u062d\u0633\u0627\u0628 \u0623\u0648\u0644\u0627\u064b' });
    return;
  }

  if (isConnecting && isAutoRetry) return;
  isConnecting = true;
  isManualDisconnect = false;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (tiktokConnection) {
    try {
      await tiktokConnection.disconnect();
    } catch (e) {
      console.log('Disconnect warning:', e.message);
    }
    tiktokConnection = null;
  }

  heartCounter = 0;
  userCombo.clear();
  userDiamondCounter.clear();
  currentUsername = username;

  if (!isAutoRetry) {
    broadcast({
      type: 'status',
      connected: false,
      connecting: true,
      username,
      message: `\u062c\u0627\u0631\u064a \u0627\u0644\u0627\u062a\u0635\u0627\u0644 \u0628\u0640 @${username}...`
    });
  }

  try {
    const Conn = await loadTikTokLibrary();

    tiktokConnection = new Conn(username, {
      processInitialData: false,
      enableExtendedGiftInfo: true
    });

    tiktokConnection.on('gift', handleGift);
    tiktokConnection.on('chat', handleChat);

    tiktokConnection.on('disconnected', () => {
      console.log(`Disconnected from @${username}`);
      broadcast({
        type: 'status',
        connected: false,
        username,
        message: `\u0627\u0646\u0642\u0637\u0639 \u0627\u0644\u0628\u062b \u0639\u0646 @${username}... \u062c\u0627\u0631\u064a \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u0627\u062a\u0635\u0627\u0644`
      });
      scheduleReconnect(username);
    });

    tiktokConnection.on('streamEnd', () => {
      console.log(`Stream ended for @${username}`);
      broadcast({
        type: 'status',
        connected: false,
        username,
        message: `\u0627\u0646\u062a\u0647\u0649 \u0628\u062b @${username}`
      });
      currentUsername = '';
    });

    const state = await tiktokConnection.connect();
    console.log(`Connected to @${username} roomId ${state.roomId || 'unknown'}`);

    broadcast({
      type: 'status',
      connected: true,
      username,
      message: `\u0645\u062a\u0635\u0644 \u0628\u0646\u062c\u0627\u062d \u0645\u0639 @${username} \u2705`
    });
  } catch (err) {
    console.error('Connection failed:', err.message);
    broadcast({
      type: 'status',
      connected: false,
      username,
      message: `\u062c\u0627\u0631\u064a \u0627\u0644\u0645\u062d\u0627\u0648\u0644\u0629 \u0645\u0639 @${username}...`
    });
    scheduleReconnect(username);
  } finally {
    isConnecting = false;
  }
}

wss.on('connection', ws => {
  ws.send(JSON.stringify({
    type: 'status',
    connected: !!tiktokConnection,
    username: currentUsername,
    message: currentUsername
      ? (tiktokConnection ? `\u0645\u062a\u0635\u0644 \u0628\u0640 @${currentUsername}` : `\u062c\u0627\u0631\u064a \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u0627\u062a\u0635\u0627\u0644 \u0628\u0640 @${currentUsername}...`)
      : '\u0623\u062f\u062e\u0644\u064a \u0627\u0633\u0645 \u0627\u0644\u062d\u0633\u0627\u0628 \u0644\u0644\u0631\u0628\u0637'
  }));

  ws.on('message', msg => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'connect') {
        connectToTikTok(data.username);
      }
    } catch (e) {
      console.error('WS message error:', e);
    }
  });
});

if (process.env.TIKTOK_USERNAME) {
  connectToTikTok(process.env.TIKTOK_USERNAME);
}
