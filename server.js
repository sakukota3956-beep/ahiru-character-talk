// 手元で動かすサーバー
// - ブラウザに画面（public/）とキャラクター画像を配る
// - Gemini Live の一時トークンを作ってブラウザに渡す（APIキーはブラウザに渡さない）
// - ElevenLabs で返事を読み上げた音声をブラウザに返す（APIキーはブラウザに渡さない）
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CHARACTER_DIR = path.join(ROOT, 'ahiru-character-talk');
const CHARACTER_FILE = path.join(CHARACTER_DIR, 'character.md');
const IMAGES_DIR = path.join(CHARACTER_DIR, 'images');
const PUBLIC_DIR = path.join(ROOT, 'public');

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = 'gemini-live-1';
const TTS_MODEL = 'eleven_flash_v2_5';
const TTS_MAX_CHARS = 200; // 1回の読み上げの上限（無料プランの文字数を守るため）

const { GEMINI_API_KEY, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID } = process.env;
for (const [name, value] of Object.entries({ GEMINI_API_KEY, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID })) {
  if (!value) console.warn(`⚠️  .env.local の ${name} が空です`);
}

// character.md の「## ポーズ」から「- 名前：説明」を読み取る
function parsePoses(markdown) {
  const section = markdown.split(/^##\s*ポーズ\s*$/m)[1]?.split(/^##\s/m)[0] ?? '';
  const poses = [];
  for (const line of section.split('\n')) {
    const m = line.match(/^\s*-\s*([a-zA-Z0-9_-]+)\s*[：:]\s*(.+)$/);
    if (m) poses.push({ name: m[1], description: m[2].trim() });
  }
  return poses.length ? poses : [{ name: 'normal', description: 'ふつう' }];
}

// character.md の「つなぎの言葉は…」の下の「  - 言葉：説明」を読み取る
function parseFillers(markdown) {
  const lines = markdown.split('\n');
  const at = lines.findIndex((l) => l.includes('つなぎの言葉は'));
  if (at < 0) return [];
  const fillers = [];
  for (const line of lines.slice(at + 1)) {
    const m = line.match(/^\s+-\s*(.+?)\s*[：:]/);
    if (!m) break;
    fillers.push(m[1]);
  }
  return fillers;
}

function buildSystemPrompt(markdown, poses) {
  return [
    markdown.trim(),
    '',
    '## このアプリでの決まり',
    '- 返事をするたびに、話し始める前に必ず set_pose ツールを1回呼び、返事の内容に合うポーズを選ぶ。',
    `- 選べるポーズ：${poses.map((p) => `${p.name}（${p.description}）`).join('、')}`,
    '- 返事は声で読み上げられる。つなぎの言葉のあとに1〜2文、合計60文字くらいまでの短い話し言葉にする。',
    '- 絵文字・記号・箇条書き・URLは使わない。',
  ].join('\n');
}

// つなぐたびに character.md を読み直して、一時トークンを作る
async function createGeminiToken() {
  const markdown = await readFile(CHARACTER_FILE, 'utf8');
  const poses = parsePoses(markdown);
  const now = Date.now();
  const body = {
    uses: 1,
    expireTime: new Date(now + 30 * 60 * 1000).toISOString(),
    newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
    // 設定はトークンに固定する（ブラウザからは変えられない）
    bidiGenerateContentSetup: {
      model: `models/${GEMINI_MODEL}`,
      generationConfig: { responseModalities: ['AUDIO'] },
      systemInstruction: { parts: [{ text: buildSystemPrompt(markdown, poses) }] },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'set_pose',
              description: 'キャラクターのポーズ（画像）を切り替える。返事のたびに、内容に合うポーズで呼ぶ。',
              parameters: {
                type: 'OBJECT',
                properties: {
                  pose: { type: 'STRING', enum: poses.map((p) => p.name), description: 'ポーズの名前' },
                },
                required: ['pose'],
              },
            },
          ],
        },
      ],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
    method: 'POST',
    headers: { 'x-goog-api-key': GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini トークン作成に失敗: ${res.status} ${await res.text()}`);
  const { name } = await res.json();
  return { token: name, poses: poses.map((p) => p.name), fillers: parseFillers(markdown) };
}

let ttsCharsUsed = 0;
// つなぎの言葉のような短い文は、一度作った声を使い回す（速くなり、文字数も減らせる）
const ttsCache = new Map();
const CACHE_MAX_CHARS = 20;

async function textToSpeech(text) {
  if (ttsCache.has(text)) {
    console.log(`🔁 読み上げ（使い回し・0文字）: ${text}`);
    return ttsCache.get(text);
  }
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}?output_format=mp3_44100_128`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: TTS_MODEL }),
  });
  if (!res.ok) throw new Error(`ElevenLabs 読み上げに失敗: ${res.status} ${await res.text()}`);
  ttsCharsUsed += text.length;
  console.log(`🔊 読み上げ ${text.length}文字（起動してから合計 ${ttsCharsUsed}文字）: ${text}`);
  const audio = Buffer.from(await res.arrayBuffer());
  if (text.length <= CACHE_MAX_CHARS) ttsCache.set(text, audio);
  return audio;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};

async function serveFile(res, baseDir, relPath) {
  const filePath = path.join(baseDir, relPath);
  if (!filePath.startsWith(baseDir + path.sep)) return send(res, 403, 'Forbidden');
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    send(res, 404, 'Not Found');
  }
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('too large');
  }
  return JSON.parse(raw || '{}');
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST' && pathname === '/api/session') {
      return send(res, 200, JSON.stringify(await createGeminiToken()), 'application/json');
    }
    if (req.method === 'POST' && pathname === '/api/tts') {
      const { text } = await readJson(req);
      const clean = String(text ?? '').trim().slice(0, TTS_MAX_CHARS);
      if (!clean) return send(res, 400, 'text が空です');
      const audio = await textToSpeech(clean);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(audio);
    }
    if (req.method === 'GET' && pathname.startsWith('/images/')) {
      return serveFile(res, IMAGES_DIR, decodeURIComponent(pathname.slice('/images/'.length)));
    }
    if (req.method === 'GET') {
      return serveFile(res, PUBLIC_DIR, pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1)));
    }
    send(res, 404, 'Not Found');
  } catch (err) {
    console.error('❌', err.message);
    send(res, 500, err.message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n🦆 キャラクタートークを起動しました → http://localhost:${PORT}\n   止めるときは Ctrl + C\n`);
});
