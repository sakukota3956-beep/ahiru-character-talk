# ahiru-character-talk

アヒルのキャラクターと声でおしゃべりできるツールです（手元のパソコンで動かします）。

- 会話：Gemini Live API（`gemini-live-1`）
- 声：ElevenLabs（`eleven_flash_v2_5`）
- キャラクター設定：`ahiru-character-talk/character.md`（つなぐたびに読み直します）
- 画像：`ahiru-character-talk/images/`（ポーズごとに、口を閉じた・少し開けた・大きく開けた3枚）

## 動かし方

1. `.env.local` を作り、キーを書く（このファイルは Git に入りません）
   ```
   GEMINI_API_KEY=
   ELEVENLABS_API_KEY=
   ELEVENLABS_VOICE_ID=
   ```
2. 起動する（Node.js 20 以上。追加のインストールは要りません）
   ```bash
   npm start
   ```
3. Chrome で http://localhost:3000 を開き、「はなしはじめる」を押してマイクを許可する

## しくみ

- APIキーはブラウザに渡しません。サーバー（`server.js`）が Gemini の一時トークンを作り、ブラウザはそのトークンで Gemini Live に直接つなぎます。ElevenLabs もサーバーから呼びます。
- Gemini Live には `set_pose` ツールを渡してあり、返事のたびに `character.md` の「ポーズ」から合うものを選んで呼びます。
- Gemini の声は鳴らさず、返事の文字を文ごとにまとめて ElevenLabs の声で読み上げます。口の画像は、読み上げの声の大きさで切り替わります。
- ElevenLabs の無料プランは月に約2万文字までなので、返事は短め（1〜2文）にしています。サーバーの画面に、読み上げた文字数が出ます。
