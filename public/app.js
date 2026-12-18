// ブラウザ側
// 1. サーバーから一時トークンをもらい、Gemini Live に直接つなぐ
// 2. マイクの音を Gemini Live に送る（キャラクターが話している間は送らない）
// 3. 返事の文字を文ごとにまとめて、サーバー経由で ElevenLabs の声で読み上げる
// 4. set_pose の指示でポーズを、読み上げの声の大きさで口の画像を切り替える

const WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

// 口の開き具合のしきい値（声の大きさ RMS）
const MOUTH_HALF = 0.03;
const MOUTH_OPEN = 0.09;
const MOUTH_SUFFIX = { closed: '', half: '-half', open: '-open' };

const el = {
  character: document.getElementById('character'),
  talk: document.getElementById('talk'),
  status: document.getElementById('status'),
  log: document.getElementById('log'),
};

let ws = null;
let audioCtx = null;
let analyser = null;
let micStream = null;
let micNode = null;

let pose = 'normal';
let mouth = 'closed';
let userBubble = null;
let charBubble = null;
let sentenceBuffer = '';
let speaking = false; // キャラクターが声を出している間 true（マイクを送らない）
let lastHeardAt = 0; // 最後に私の言葉が届いた時刻（出だしの速さを測る）
let measuring = false;

// ---------- 画像 ----------
function showImage() {
  const src = `/images/${pose}${MOUTH_SUFFIX[mouth]}.png`;
  if (!el.character.src.endsWith(src)) el.character.src = src;
}

function preloadImages(poses) {
  for (const p of poses) for (const s of Object.values(MOUTH_SUFFIX)) new Image().src = `/images/${p}${s}.png`;
}

function setPose(name) {
  pose = name;
  showImage();
}

// ---------- 吹き出し ----------
function addBubble(who) {
  const li = document.createElement('li');
  li.className = `bubble ${who}`;
  el.log.append(li);
  return li;
}

function appendText(bubble, text) {
  bubble.textContent += text;
  bubble.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

function setStatus(text) {
  el.status.textContent = text;
}

// ---------- 読み上げ（ElevenLabs） ----------
const speechQueue = [];
let playing = false;
const audioCache = new Map(); // つなぎの言葉など短い文の声を使い回す

function speak(text) {
  let job = audioCache.get(text);
  if (!job) {
    job = fetchSpeech(text);
    if (text.length <= 20) {
      audioCache.set(text, job);
      job.catch(() => audioCache.delete(text));
    }
  }
  speechQueue.push(job); // 先に取りに行っておき、届いた順ではなく、言った順に鳴らす
  if (!playing) playQueue();
}

// つなぎの言葉の声を、話しかける前に作っておく（最初の声がすぐ出るように）
function preloadFillers(fillers) {
  for (const f of fillers) {
    const text = `${f}。`;
    if (audioCache.has(text)) continue;
    const job = fetchSpeech(text);
    audioCache.set(text, job);
    job.catch(() => audioCache.delete(text));
  }
}

function fetchSpeech(text) {
  return fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
    .then(async (r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(await r.text()))))
    .then((buf) => audioCtx.decodeAudioData(buf));
}

async function playQueue() {
  playing = true;
  speaking = true;
  while (speechQueue.length) {
    try {
      await playBuffer(await speechQueue.shift());
    } catch (err) {
      console.error(err);
      setStatus('読み上げに失敗しました（くわしくはサーバーの画面を見てね）');
    }
  }
  playing = false;
  mouth = 'closed';
  showImage();
  // 部屋に残った声を拾わないよう、少し待ってからマイクを戻す
  setTimeout(() => {
    if (!playing) speaking = false;
  }, 400);
}

function playBuffer(buffer) {
  if (measuring) {
    measuring = false;
    const sec = ((performance.now() - lastHeardAt) / 1000).toFixed(1);
    setStatus(`出だしまで ${sec} 秒（話し終わってから声が出るまで）`);
    console.log(`⏱ 出だしまで ${sec} 秒`);
  }
  return new Promise((resolve) => {
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(analyser);
    src.onended = resolve;
    src.start();
  });
}

// 声の大きさに合わせて口を動かす
function startMouthLoop() {
  const data = new Float32Array(analyser.fftSize);
  let last = 0;
  const tick = (t) => {
    if (playing && t - last > 70) {
      last = t;
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += v * v;
      const rms = Math.sqrt(sum / data.length);
      const next = rms >= MOUTH_OPEN ? 'open' : rms >= MOUTH_HALF ? 'half' : 'closed';
      if (next !== mouth) {
        mouth = next;
        showImage();
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// 返事の文字を、文の区切りでまとめて読み上げる
// 最初の文（つなぎの言葉）は、続きを待たずに届いたらすぐ読み上げる
const SENTENCE_END = /^[\s\S]*?[。！？!?\n]+/;

function pushReplyText(text) {
  sentenceBuffer += text;
  let m;
  while ((m = sentenceBuffer.match(SENTENCE_END))) {
    const sentence = m[0].trim();
    sentenceBuffer = sentenceBuffer.slice(m[0].length);
    if (sentence) {
      speak(sentence);
    }
  }
}

function flushReply() {
  const rest = sentenceBuffer.trim();
  sentenceBuffer = '';
  if (rest) speak(rest);
  charBubble = null;
}

// ---------- Gemini Live ----------
function send(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function handleMessage(msg) {
  if (msg.setupComplete) {
    setStatus('聞いています。話しかけてね');
    startMic();
    return;
  }

  if (msg.toolCall) {
    userBubble = null;
    const responses = [];
    for (const call of msg.toolCall.functionCalls ?? []) {
      if (call.name === 'set_pose' && call.args?.pose) setPose(call.args.pose);
      responses.push({ id: call.id, name: call.name, response: { result: 'ok' } });
    }
    send({ toolResponse: { functionResponses: responses } });
    return;
  }

  if (msg.goAway) setStatus('まもなく接続が切れます');

  const sc = msg.serverContent;
  if (!sc) return;

  // 私の言葉（右の吹き出し）
  if (sc.inputTranscription?.text) {
    if (!userBubble) userBubble = addBubble('user');
    appendText(userBubble, sc.inputTranscription.text);
    lastHeardAt = performance.now();
    measuring = true;
  }

  // キャラクターの返事（左の吹き出し）。Gemini の声（inlineData）は鳴らさない
  if (sc.outputTranscription?.text) {
    userBubble = null;
    if (!charBubble) charBubble = addBubble('character');
    appendText(charBubble, sc.outputTranscription.text);
    pushReplyText(sc.outputTranscription.text);
  }

  if (sc.generationComplete || sc.turnComplete) flushReply();
}

async function startMic() {
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const source = audioCtx.createMediaStreamSource(micStream);
  micNode = new AudioWorkletNode(audioCtx, 'mic-processor');
  micNode.port.onmessage = (e) => {
    if (speaking) return;
    send({ realtimeInput: { audio: { data: toBase64(e.data), mimeType: 'audio/pcm;rate=16000' } } });
  };
  source.connect(micNode);
}

async function start() {
  el.talk.disabled = true;
  setStatus('つないでいます…');
  try {
    if (!audioCtx) {
      audioCtx = new AudioContext();
      await audioCtx.audioWorklet.addModule('/mic-worklet.js');
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.connect(audioCtx.destination);
      startMouthLoop();
    }
    await audioCtx.resume();

    const res = await fetch('/api/session', { method: 'POST' });
    if (!res.ok) throw new Error(await res.text());
    const { token, poses, fillers } = await res.json();
    preloadImages(poses);
    preloadFillers(fillers ?? []);
    setPose(poses.includes('normal') ? 'normal' : poses[0]);

    ws = new WebSocket(`${WS_URL}?access_token=${encodeURIComponent(token)}`);
    ws.onopen = () => send({ setup: {} }); // 設定はサーバーがトークンに入れてある
    ws.onmessage = async (e) => handleMessage(JSON.parse(typeof e.data === 'string' ? e.data : await e.data.text()));
    ws.onclose = (e) => {
      stopMic();
      ws = null;
      setTalkButton(false);
      if (e.code === 1000) setStatus('おしゃべりを終わりました');
      else if (/quota/i.test(e.reason)) setStatus('Gemini の無料の利用枠を使い切りました。しばらく時間をおいてから試してね');
      else setStatus(`接続が切れました（${e.code} ${e.reason || ''}）。もう一度ボタンを押してね`);
    };
    setTalkButton(true);
  } catch (err) {
    console.error(err);
    setStatus(`つなげませんでした：${err.message}`);
    setTalkButton(false);
  } finally {
    el.talk.disabled = false;
  }
}

function stopMic() {
  micNode?.disconnect();
  micNode = null;
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
}

function setTalkButton(on) {
  el.talk.textContent = on ? 'おしゃべりをやめる' : 'はなしはじめる';
  el.talk.classList.toggle('on', on);
}

el.talk.addEventListener('click', () => (ws ? ws.close(1000) : start()));
preloadImages(['normal']);
