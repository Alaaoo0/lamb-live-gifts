const express = require('express');
const { WebcastPushConnection } = require('tiktok-live-connector');
const { WebSocketServer } = require('ws');
const giftMap = require('./giftMap.json');

const app = express();
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

const wss = new WebSocketServer({ server });

app.use(express.static('public'));
app.use('/videos', express.static('videos'));

const tiktokUsername = process.env.TIKTOK_USERNAME || 'YOUR_TIKTOK_USERNAME';
const tiktokConnection = new WebcastPushConnection(tiktokUsername, {
  processInitialData: false,
  enableExtendedGiftInfo: true
});

// 100 قلب = ضحك
const HEART_GIFT_NAMES = ['Heart', 'Heart Me', 'Finger Heart', 'قلب'];
const HEART_THRESHOLD = 100;
let heartCounter = 0;

// 1000 عملة = غناء باسم الداعم
const SING_THRESHOLD = 1000;
const userDiamondCounter = new Map();

const userCombo = new Map();

function broadcast(data) {
  wss.clients.forEach(client => {
    if (client.readyState === 1) {
      client.send(JSON.stringify(data));
    }
  });
}

tiktokConnection.connect().then(state => {
  console.log(`Connected to roomId ${state.roomId}`);
}).catch(err => {
  console.error('Connection failed:', err);
});

tiktokConnection.on('gift', data => {
  const giftName = data.giftName || '';
  const user = data.uniqueId || 'supporter';
  const nickname = data.nickname || user;
  const repeatCount = data.repeatCount || 1;
  const diamonds = data.diamondCount || data.giftDetails?.diamondCount || 0;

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

  // 3) باقي الهدايا من giftMap
  const videoFile = giftMap[giftName];
  if (videoFile) {
    broadcast({ type: 'gift', gift: giftName, video: videoFile });
  }
});
