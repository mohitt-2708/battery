# Battery

Premium AI chat app — Bright milkish-white / Dark chocolate theme, clean and minimal.
Full-stack, zero paid services, zero npm dependencies (Node 18+ only).

## Structure

- index.html — frontend (existing premium app, all features)
- server.js — Node backend: static hosting + AI proxy + JSON database API
- package.json — start scripts
- .env.example — copy to .env, add your API keys (keys stay server-side)
- data/db.json — local chat database (created automatically)
- README.md — this file

## Run

1. Install Node 18 or newer.
2. In this folder, copy .env.example to .env and fill in at least one key
   (GEMINI_API_KEY recommended).
3. Start the server:

   npm start

4. Open http://localhost:3000 in the browser. Chat works through the
   server proxy, so keys never reach the browser.

No build step, no npm install needed (zero dependencies).
For auto-restart while editing: npm run dev
Python alternative (same features, stdlib only): python3 server.py
## How chat stays working

- Stable Gemini model order first (2.5-flash, 2.5-flash-lite, 2.0-flash),
  so an overloaded model does not block chat.
- 20-second timeout per attempt; 503/429/timeout automatically falls
  through to the next model, then to another provider if its key is set.
- Errors are shown clearly in chat — never silent.

## API

- GET  /api/health — server status
- POST /api/proxy  — AI provider proxy (allow-listed hosts only,
  server-side key injection, 20s timeout)
- GET  /api/chats  — read local chat database
- POST /api/chats  — save/update a chat in data/db.json

## Security notes

- .env and data/ are git-ignored; never commit real keys.
- The proxy only forwards to known AI provider hosts over HTTPS.
- Static hosting refuses to serve .env and data/.
- Proxy is rate-limited to 60 requests/minute per IP.

## Troubleshooting

- Chat reply nahi aata: .env mein key check karo, server restart karo,
  chat mein dikha error padho (401 key, 429 quota, 503 model busy).
- SERVER OFFLINE pill: npm start chalao, phir http://localhost:3000 kholo.
- Port busy hai: .env mein PORT=3001 karke restart karo.
- Gemini 503 high demand: app khud stable model/provider par fallback
  karta hai; phir bhi atke to Settings mein dusra provider chuno.
- Shortcuts: Ctrl+K composer focus, Ctrl+/ Polish panel, Esc band.

- Proxy is rate-limited to 60 requests/minute per IP.

## Troubleshooting

- Chat reply nahi aata: .env mein key check karo, server restart karo,
  chat mein dikha error padho (401 key, 429 quota, 503 model busy).
- SERVER OFFLINE pill: npm start chalao, phir http://localhost:3000 kholo.
- Port busy hai: .env mein PORT=3001 karke restart karo.
- Gemini 503 high demand: app khud stable model/provider par fallback
  karta hai; phir bhi atke to Settings mein dusra provider chuno.
- Shortcuts: Ctrl+K composer focus, Ctrl+/ Polish panel, Esc band.


## Testing

```bash
npm test          # Node smoke tests (spawns its own server on an ephemeral port)
npm run test:py   # Python server smoke tests
npm run check     # syntax checks plus both smoke suites
```
