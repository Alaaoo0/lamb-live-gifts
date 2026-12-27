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

// 100 قلب = ضحك
const HEART_GIFT_NAMES = ['Heart', 'Heart Me', 'Finger Heart', 'قلب'];
const HEART_THRESHOLD = 100;
let heartCounter = 0;

// 1000 عملة أو أكثر = غناء باسم الداعم
const SING_THRESHOLD = 1000;
const userDiamondCounter = new Map();
const userCombo = new Map();

let ConnectionClass = null;

async function loadTikTokLibrary() {
  if (ConnectionClass) return ConnectionClass;

  const mod = await import('tiktok-live-connector');

  // إلغاء مسار EulerStream المدفوع حتى ما يطلع خطأ 401 مزعج
  if (mod.RoomIdRouteConfig) {
    mod.RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
  }

  ConnectionClass =
    mod.TikTokLiveConnection ||
    mod.WebcastPushConnection ||
    (mod.default && (mod.default.TikTokLiveConnection || mod.default.WebcastPushConnection));

  if (!ConnectionClass) {
    throw new Error('لم يتم العثور على كلاس الاتصال داخل المكتبة');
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
  // استخراج البيانات لدعم v1 و v2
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

  // ✅ اسم الداعم الحقيقي (صاحب الهدية) وليس اسم صاحب الحساب
  const nickname =
    userObj.nickname ||
    data.nickname ||
    uniqueId ||
    'الداعم الغالي';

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

  // 1) هدية القلب: تجميع حتى 100 -> laugh.mp4
  if (HEART_GIFT_NAMES.some(n => giftName.toLowerCase() === n.toLowerCase())) {
    heartCounter += delta;
    console.log(`Heart count: ${heartCounter}/${HEART_THRESHOLD}`);

    if (heartCounter >= HEART_THRESHOLD) {
      heartCounter = 0;
      userCombo.clear();
      broadcast({ type: 'gift', gift: 'Heart x100', video: 'laugh.mp4' });
    }

    if (data.repeatEnd) userCombo.delete(user);
    return;
  }

  // 2) أي هدية بقيمة 1000 عملة أو أكثر (أو مجموع الداعم >= 1000) -> sing.mp4 باسمه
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
      username: uniqueId,
      nickname: nickname
    });
    return;
  } else if (newTotal > 0) {
    userDiamondCounter.set(user, newTotal);
  }

  if (data.repeatEnd) userCombo.delete(user);

  // 3) باقي الهدايا من giftMap
  const matchedKey = Object.keys(giftMap).find(
    k => k.toLowerCase() === giftName.toLowerCase()
  );
  if (matchedKey) {
    broadcast({ type: 'gift', gift: giftName, video: giftMap[matchedKey] });
  }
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
    broadcast({ type: 'status', connected: false, message: 'اكتبي اسم الحساب أولاً' });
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
      message: `جاري الاتصال بـ @${username}...`
    });
  }

  try {
    const Conn = await loadTikTokLibrary();

    tiktokConnection = new Conn(username, {
      processInitialData: false,
      enableExtendedGiftInfo: true
    });

    tiktokConnection.on('gift', handleGift);

    tiktokConnection.on('disconnected', () => {
      console.log(`Disconnected from @${username}`);
      broadcast({
        type: 'status',
        connected: false,
        username,
        message: `انقطع البث عن @${username}... جاري إعادة الاتصال`
      });
      scheduleReconnect(username);
    });

    tiktokConnection.on('streamEnd', () => {
      console.log(`Stream ended for @${username}`);
      broadcast({
        type: 'status',
        connected: false,
        username,
        message: `انتهى بث @${username}`
      });
      currentUsername = '';
    });

    const state = await tiktokConnection.connect();
    console.log(`Connected to @${username} roomId ${state.roomId || 'unknown'}`);

    broadcast({
      type: 'status',
      connected: true,
      username,
      message: `متصل بنجاح مع @${username} ✅`
    });
  } catch (err) {
    console.error('Connection failed:', err.message);
    broadcast({
      type: 'status',
      connected: false,
      username,
      message: `جاري المحاولة مع @${username}...`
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
      ? (tiktokConnection ? `متصل بـ @${currentUsername}` : `جاري إعادة الاتصال بـ @${currentUsername}...`)
      : 'أدخلي اسم الحساب للربط'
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
