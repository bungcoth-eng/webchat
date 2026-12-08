# WebChat — Real-time Thai ⇄ Vietnamese Chat with Voice Translation

Real-time web chat for two people speaking different languages (e.g. one Thai, one Vietnamese, possibly in different countries). Text messages and push-to-talk voice messages are auto-detected (Thai vs Vietnamese) and translated to the other language server-side, using free unofficial Google endpoints (no API keys).

## Features

- **Rooms** — open the page, enter a room code + nickname, join. Anyone with the same room code sees the same chat live.
- **Text translation** — server auto-detects Thai (`\u0E00-\u0E7F`) vs Vietnamese (Latin + diacritics) and translates to the other language. Each bubble shows the original + translation with a TH/VN badge.
- **Voice (PTT)** — press-and-hold (or click-to-toggle) the microphone button; Chrome's `webkitSpeechRecognition` transcribes your speech, sends it through the same translation flow, and the translated text is played aloud as audio in the target language.
- **In-memory history** — last 100 messages per room are sent to a joining socket.
- **Sound toggle** — mute incoming TTS audio (button in the top bar).
- **Autoplay-safe** — audio unlocks on the first user gesture; if the `/tts` proxy fails, the app falls back to `speechSynthesis` with a matching voice.

## Requirements

- Node.js 18+ (tested with Node 24)
- **Google Chrome** for voice (speech recognition) — other browsers show a banner and get text chat only

## Setup

```bash
cd webchat
npm install
npm start
```

Open **http://localhost:3000** in Chrome.

## Using it for two people

- **Same machine / LAN:** both people open `http://localhost:3000` (or the machine's LAN IP, e.g. `http://192.168.x.x:3000`) and use the same room code.
- **Different countries:** deploy on a VPS (`PORT=80 npm start` or behind nginx), or expose your local server with an SSH tunnel / Cloudflare Tunnel (cloudflared) / ngrok. Example:
  - `cloudflared tunnel --url http://localhost:3000`
  - `ngrok http 3000`

The server listens on `PORT` (default 3000).

## REST proxies (used by the frontend, no keys needed)

| Endpoint | Description |
| --- | --- |
| `GET /translate?q=<text>&sl=auto&tl=vi|th` | Proxies `translate.googleapis.com` (client=gtx), returns JSON `{translated, sl, tl}` |
| `GET /tts?q=<text>&tl=vi|th` | Proxies Google `translate_tts`, returns `audio/mpeg` bytes (long-lived cache headers) |

Both return `502` when the upstream service is unavailable, and `400` on missing/oversized `q`.

## Files

```
webchat/
├── package.json
├── server.js       # Express + Socket.IO, translation/TTS proxies
├── public/
│   ├── index.html
│   ├── style.css
│   └── app.js
└── README.md
```

## Notes

- Language detection is script-based: any Thai-script character ⇒ Thai, otherwise Vietnamese. The source language is included in each broadcast as `lang` (`th`/`vi`), and the target language as `tl`.
- Message history is per-room and in-memory (resets when the server restarts).
- The free Google translation endpoint is unofficial and may rate-limit; the app tolerates failures gracefully (messages still broadcast with original text only).
