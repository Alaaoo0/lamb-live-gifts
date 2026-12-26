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

// 100 قلب = ضحك
const HEART_GIFT_NAMES = ['Heart', 'Heart Me', 'Finger Heart', 'قلب'];
const HEART_THRESHOLD = 100;
let heartCounter = 0;

// 1000 عملة = غناء باسم الداعم
const SING_THRESHOLD = 1000;
const userDiamondCounter = new Map();
const userCombo = new Map();

// تحميل مكتبة tiktok-live-connector بطريقة تدعم v1 و v2 (ESM)
let ConnectionClass = null;
async function loadTikTokLibrary() {
  if (ConnectionClass) return ConnectionClass;

  const mod = await import('tiktok-live-connector');
  ConnectionClass =
    mod.TikTokLiveConnection ||
    mod.WebcastPushConnection ||
    (mod.default && (mod.default.TikTokLiveConnection || mod.default.WebcastPushConnection));

  if (!ConnectionClass) {
    throw new Error('لم يتم العثور على كلاس الاتصال داخل مكتبة tiktok-live-connector');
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
  // دعم هيكلية البيانات في v1 و v2
  const giftName = (data.giftName || data.gift?.name || data.giftDetails?.giftName || '').trim();
  const user = data.uniqueId || data.user?.uniqueId || 'supporter';
  const nickname = data.nickname || data.user?.nickname || user;
  const repeatCount = data.repeatCount || 1;
  const diamonds = data.diamondCount || data.gift?.diamondCount || data.giftDetails?.diamondCount || 0;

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

  // 2) هدية 1000 عملة أو مجموع الداعم 1000 -> sing.mp4 باسمه
  const prevTotal = userDiamondCounter.get(user) || 0;
  const newTotal = prevTotal + (diamonds * delta);
  const comboValue = diamonds * repeatCount;

  if (comboValue >= SING_THRESHOLD || newTotal >= SING_THRESHOLD) {
    userDiamondCounter.delete(user);
    userCombo.delete(user);
    broadcast({
      type: 'sing',
      gift: giftName,
      video: 'sing.mp4',
      username: user,
      nickname: nickname
    });
    return;
  } else if (newTotal > 0) {
    userDiamondCounter.set(user, newTotal);
  }

  if (data.repeatEnd) userCombo.delete(user);

  // 3) باقي الهدايا من giftMap (بدون حساسية لحالة الأحرف)
  const matchedKey = Object.keys(giftMap).find(
    k => k.toLowerCase() === giftName.toLowerCase()
  );
  if (matchedKey) {
    broadcast({ type: 'gift', gift: giftName, video: giftMap[matchedKey] });
  }
}

async function connectToTikTok(rawUsername) {
  const username = (rawUsername || '').trim().replace(/^@/, '');
  if (!username) {
    broadcast({ type: 'status', connected: false, message: 'اكتبي اسم الحساب أولاً' });
    return;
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

  broadcast({
    type: 'status',
    connected: false,
    connecting: true,
    username,
    message: `جاري الاتصال بـ @${username}...`
  });

  try {
    const Conn = await loadTikTokLibrary();

    tiktokConnection = new Conn(username, {
      processInitialData: false,
      enableExtendedGiftInfo: true
    });

    tiktokConnection.on('gift', handleGift);

    tiktokConnection.on('disconnected', () => {
      broadcast({
        type: 'status',
        connected: false,
        username,
        message: `انقطع البث عن @${username}`
      });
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
      message: `فشل الاتصال بـ @${username}: ${err.message}`
    });
  }
}

wss.on('connection', ws => {
  ws.send(JSON.stringify({
    type: 'status',
    connected: !!tiktokConnection,
    username: currentUsername,
    message: currentUsername ? `متصل بـ @${currentUsername}` : 'أدخلي اسم الحساب للربط'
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
