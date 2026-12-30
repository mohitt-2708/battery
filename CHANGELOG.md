# Changelog

## Unreleased

- Implemented the documented 60 requests/minute/IP proxy rate limit in both servers (429 with Retry-After in Node), serialised Python chat database access with a lock, aligned the default port to 3000, completed .env.example provider keys, and added Python smoke tests plus npm run check.
- Hardened proxy validation in server.js and server.py: plain-object payloads, https-only allowlisted hosts, no URL credentials or non-default ports, method/header/body validation, forbidden-header stripping, no redirect following, upstream timeout and response-size limits, and Anthropic/OpenAI parity in the Node server.
- Hardened static serving: decoded traversal, dotfiles, data/tests, server and package files are blocked; symlink escapes are rejected; only known asset types are served with security headers.
- Hardened chat validation: strict id/message/field shape, duplicate-id update instead of duplicates, chat/message limits, atomic database writes and corrupt-database preservation.
- Fixed the Node request-body reader and made npm test self-contained: it spawns server.js on an ephemeral port and runs 39 proxy/static/chat checks.


## 1.0.0 — Perfect build

- Full-stack restructure: Node backend (server.js) + Python alternative
  (server.py), both zero-dependency, keys safe in .env, JSON chat DB.
- Chat resilience: stable Gemini model order, 20s timeout, automatic
  model + cross-provider fallback, clear in-chat errors (never silent).
- Premium theme kept: Bright milkish-white / Dark chocolate, minimal.
- Polish settings: large text, compact, reduce motion, contrast,
  auto-scroll, timestamps, quick prompts, word count, export/copy/backup.
- Server health pill + automatic chat sync to data/db.json.
- Nested chat threads, Get Notes, Memory summary, mobile responsive,
  performance (content-visibility, lazy images), accessibility
  (focus-visible, reduced motion, warm selection).
- Hardening: proxy allow-list, rate limit, security headers,
  offline/error toasts, graceful shutdown.
- Tests: npm test smoke suite (health, frontend, .env protection,
  proxy allow-list, chat DB round-trip).
