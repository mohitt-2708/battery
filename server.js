"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const ROOT_REAL = fs.realpathSync(ROOT);
const DB_PATH = path.join(ROOT, "data", "db.json");
// ---- tiny .env loader (KEY=value lines, no dependency) ----
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(String.fromCharCode(10))) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].trim();
    }
  }
} catch (e) { console.warn('Could not read .env:', e.message); }

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 1024 * 1024;
const DATA_DIR = path.join(ROOT, 'data');
const PROVIDER_HOSTS = {
  'generativelanguage.googleapis.com': { env: 'GEMINI_API_KEY', header: 'x-goog-api-key' },
  'api.anthropic.com': { env: 'ANTHROPIC_API_KEY', header: 'x-api-key' },
  'api.openai.com': { env: 'OPENAI_API_KEY', header: 'authorization' },
  'integrate.api.nvidia.com': { env: 'NVIDIA_API_KEY', header: 'authorization' },
  'api.deepseek.com': { env: 'DEEPSEEK_API_KEY', header: 'authorization' },
  'api.mistral.ai': { env: 'MISTRAL_API_KEY', header: 'authorization' },
  'api.groq.com': { env: 'GROQ_API_KEY', header: 'authorization' },
  'openrouter.ai': { env: 'OPENROUTER_API_KEY', header: 'authorization' }
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/markdown', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function readDb() {
  try { const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); if (!db || typeof db !== 'object' || Array.isArray(db) || !Array.isArray(db.chats)) return { chats: [], users: [], sessions: {} }; db.users = Array.isArray(db.users) ? db.users : []; db.sessions = db.sessions && typeof db.sessions === 'object' && !Array.isArray(db.sessions) ? db.sessions : {}; db.chats = db.chats.filter(c => c && typeof c === 'object' && !Array.isArray(c) && (typeof c.id === 'string' || typeof c.id === 'number') && Array.isArray(c.messages)); return db; }
  catch (e) { return { chats: [] }; }
}
function writeDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = DB_PATH + '.' + process.pid + '.tmp'; fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2)); fs.renameSync(tmpPath, DB_PATH);
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  res.end(body);
}
async function drainRequest(req) { try { await readBody(req); } catch {} }
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) { const e = new Error('payload too large'); e.status = 413; reject(e); return; }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

// POST /api/proxy { url, method, headers, body }
// Forwards to an allow-listed AI provider, injecting the server-side key
// from .env when present, so the browser never needs to hold the real key.
const rateBuckets = new Map(); function rateLimited(req) { const ip = req.socket.remoteAddress || 'local'; const now = Date.now(); const bucket = (rateBuckets.get(ip) || []).filter(t => now - t < 60000); bucket.push(now); rateBuckets.set(ip, bucket); return bucket.length > 60; } async function handleProxy(req, res) { if (rateLimited(req)) { await drainRequest(req); res.setHeader('Retry-After', '60'); return sendJson(res, 429, { error: 'Rate limit: 60 requests/minute. Thoda ruko Boss.' }); }
  if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) { await drainRequest(req); return sendJson(res, 415, { error: 'Content-Type must be application/json' }); }
  let payload;
  try { payload = JSON.parse(await readBody(req)); }
  catch (e) { return sendJson(res, e.status || 400, { error: e.status === 413 ? 'Payload too large' : 'Invalid JSON body' }); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return sendJson(res, 400, { error: 'Invalid proxy payload' });
  let target;
  try { target = new URL(payload.url); }
  catch (e) { return sendJson(res, 400, { error: 'Invalid target URL' }); }
  const provider = PROVIDER_HOSTS[target.hostname];
  if (!provider || target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443')) {
    return sendJson(res, 403, { error: 'Provider not allow-listed: ' + target.hostname });
  }
  if (payload.headers !== undefined && (!payload.headers || typeof payload.headers !== 'object' || Array.isArray(payload.headers))) return sendJson(res, 400, { error: 'Invalid proxy headers' });
  const headers = Object.assign({}, payload.headers || {});
  const serverKey = process.env[provider.env];
  const hasBrowserKey = Object.keys(headers).some((k) => k.toLowerCase() === provider.header.toLowerCase());
  if (serverKey && !hasBrowserKey) {
    if (provider.header === 'authorization') headers['Authorization'] = 'Bearer ' + serverKey;
    else headers[provider.header] = serverKey;
  }
  const upstreamMethod = String(payload.method || 'POST').toUpperCase();
  if (!['GET', 'POST'].includes(upstreamMethod)) return sendJson(res, 400, { error: 'Invalid proxy method' });
  if (payload.headers && Object.entries(payload.headers).some(([k, v]) => typeof v !== 'string' || v.length > 8192 || /[\r\n]/.test(k + v))) return sendJson(res, 400, { error: 'Invalid proxy headers' });
  if (target.pathname.endsWith('/models') && upstreamMethod !== 'GET') return sendJson(res, 400, { error: 'Models requests must use GET' });
  if (upstreamMethod === 'GET' && payload.body !== undefined) return sendJson(res, 400, { error: 'GET proxy requests must not include a body' });
  delete headers['host']; delete headers['content-length'];
  try {
    const upstream = await fetch(target.toString(), {
      method: upstreamMethod,
      headers: headers,
      body: upstreamMethod === 'GET' ? undefined : (typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body || {})),
      signal: AbortSignal.timeout(20000)
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
    res.end(text);
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    sendJson(res, timeout ? 504 : 502, { error: timeout ? 'Provider timeout (20s)' : 'Provider unreachable: ' + e.message });
  }
}

function hashPassword(pw){const salt=crypto.randomBytes(16).toString('hex');const hash=crypto.scryptSync(pw,salt,64).toString('hex');return salt+':'+hash;}
function verifyPassword(pw,stored){try{const[salt,hash]=String(stored).split(':');const test=crypto.scryptSync(pw,salt,64);return crypto.timingSafeEqual(test,Buffer.from(hash,'hex'));}catch{return false;}}
function parseCookies(req){const out={};for(const part of String(req.headers.cookie||'').split(';')){const i=part.indexOf('=');if(i>0)out[part.slice(0,i).trim()]=decodeURIComponent(part.slice(i+1).trim());}return out;}
function sessionUser(req,db){const token=parseCookies(req).session;if(!token)return null;const s=(db.sessions||{})[crypto.createHash('sha256').update(token).digest('hex')];if(!s||s.expires<Date.now())return null;return (db.users||[]).find(u=>u.id===s.userId)||null;}
function startSession(req,res,db,user){const token=crypto.randomBytes(32).toString('hex');db.sessions=db.sessions||{};db.sessions[crypto.createHash('sha256').update(token).digest('hex')]={userId:user.id,expires:Date.now()+30*24*3600*1000};writeDb(db);res.setHeader('Set-Cookie','session='+token+'; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000');}
async function handleAuth(req,res,url){const db=readDb();db.users=db.users||[];db.sessions=db.sessions||{};if(url.pathname==='/api/auth/me'&&req.method==='GET'){const u=sessionUser(req,db);return sendJson(res,u?200:401,u?{user:{id:u.id,email:u.email,name:u.name}}:{error:'Not signed in'});}
if(req.method!=='POST'){await drainRequest(req);return sendJson(res,405,{error:'Method not allowed'});}
if(!String(req.headers['content-type']||'').toLowerCase().includes('application/json')){await drainRequest(req);return sendJson(res,415,{error:'Content-Type must be application/json'});}
let body;try{body=JSON.parse(await readBody(req)||'{}');}catch(e){return sendJson(res,e.status||400,{error:e.status?'Payload too large':'Invalid JSON'});}
if(url.pathname==='/api/auth/logout'){const token=parseCookies(req).session;if(token)delete db.sessions[crypto.createHash('sha256').update(token).digest('hex')];writeDb(db);res.setHeader('Set-Cookie','session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');return sendJson(res,200,{ok:true});}
const email=String(body.email||'').trim().toLowerCase();const password=String(body.password||'');const name=String(body.name||'').trim().slice(0,80);
if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||password.length<8)return sendJson(res,400,{error:'Valid email and password of 8+ characters required'});
if(url.pathname==='/api/auth/signup'){if(db.users.some(u=>u.email===email))return sendJson(res,409,{error:'Account already exists'});const user={id:crypto.randomUUID(),email,name:name||email.split('@')[0],passwordHash:hashPassword(password),createdAt:Date.now()};db.users.push(user);startSession(req,res,db,user);return sendJson(res,201,{user:{id:user.id,email:user.email,name:user.name}});}
if(url.pathname==='/api/auth/login'){const user=db.users.find(u=>u.email===email);if(!user||!verifyPassword(password,user.passwordHash))return sendJson(res,401,{error:'Invalid email or password'});startSession(req,res,db,user);return sendJson(res,200,{user:{id:user.id,email:user.email,name:user.name}});}
return sendJson(res,404,{error:'Not found'});}
const OAUTH={google:{id:()=>process.env.GOOGLE_CLIENT_ID,secret:()=>process.env.GOOGLE_CLIENT_SECRET,auth:'https://accounts.google.com/o/oauth2/v2/auth',token:'https://oauth2.googleapis.com/token',scope:'openid email profile'},github:{id:()=>process.env.GITHUB_CLIENT_ID,secret:()=>process.env.GITHUB_CLIENT_SECRET,auth:'https://github.com/login/oauth/authorize',token:'https://github.com/login/oauth/access_token',scope:'read:user user:email'},apple:{id:()=>process.env.APPLE_CLIENT_ID,secret:()=>process.env.APPLE_CLIENT_SECRET,auth:'https://appleid.apple.com/auth/authorize',token:'https://appleid.apple.com/auth/token',scope:'name email'}};
function oauthBase(req){return process.env.OAUTH_REDIRECT_BASE||((req.headers['x-forwarded-proto']||'http')+'://'+req.headers.host);}
function appleSecret(){if(process.env.APPLE_CLIENT_SECRET)return process.env.APPLE_CLIENT_SECRET;const team=process.env.APPLE_TEAM_ID,key=process.env.APPLE_KEY_ID,priv=(process.env.APPLE_PRIVATE_KEY||'').replace(/\\n/g,'\n');if(!team||!key||!priv)return '';const b=o=>Buffer.from(JSON.stringify(o)).toString('base64url');const now=Math.floor(Date.now()/1000);const data=b({alg:'ES256',kid:key})+'.'+b({iss:team,iat:now,exp:now+3600,aud:'https://appleid.apple.com',sub:process.env.APPLE_CLIENT_ID});const sig=crypto.sign('sha256',Buffer.from(data),{key:priv,dsaEncoding:'ieee-p1363'}).toString('base64url');return data+'.'+sig;}
function oauthSetup(res,p){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end('<meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0b0b12;color:#fff;display:grid;place-items:center;height:100vh;margin:0"><div style="max-width:420px;padding:32px;border:1px solid #333;border-radius:20px"><h2>'+p+' sign-in setup needed</h2><p>Set the provider client ID and secret in .env, then restart the server.</p><p><a style="color:#a78bfa" href="/">Back to app</a></p></div>');}
async function handleOAuth(req,res,url){const parts=url.pathname.split('/');const provider=parts[4];const cfg=OAUTH[provider];if(!cfg)return sendJson(res,404,{error:'Unknown provider'});const clientId=cfg.id();const secret=provider==='apple'?appleSecret():cfg.secret();if(!clientId||!secret)return oauthSetup(res,provider[0].toUpperCase()+provider.slice(1));const redirect=oauthBase(req)+'/api/auth/oauth/'+provider+'/callback';
if(parts[5]!=='callback'){const state=crypto.randomBytes(16).toString('hex');res.setHeader('Set-Cookie','oauth_state='+state+'; HttpOnly; SameSite=Lax; Path=/; Max-Age=600');const q=new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:'code',scope:cfg.scope,state});if(provider==='apple')q.set('response_mode','form_post');res.writeHead(302,{Location:cfg.auth+'?'+q});return res.end();}
let code=url.searchParams.get('code'),state=url.searchParams.get('state');if(req.method==='POST'){const body=new URLSearchParams(await readBody(req));code=body.get('code');state=body.get('state');}
if(!code||!state||parseCookies(req).oauth_state!==state){res.writeHead(302,{Location:'/?oauth=failed'});return res.end();}
try{const tr=await fetch(cfg.token,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:new URLSearchParams({client_id:clientId,client_secret:secret,code,grant_type:'authorization_code',redirect_uri:redirect})});const tok=await tr.json();if(!tr.ok||(!tok.access_token&&!tok.id_token))throw new Error('token');let email='',name='',pid='';
if(provider==='google'){const u=await(await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:'Bearer '+tok.access_token}})).json();email=u.email;name=u.name;pid=u.sub;}
else if(provider==='github'){const h={Authorization:'Bearer '+tok.access_token,Accept:'application/vnd.github+json','User-Agent':'battery'};const u=await(await fetch('https://api.github.com/user',{headers:h})).json();email=u.email;name=u.name||u.login;pid=String(u.id);if(!email){const es=await(await fetch('https://api.github.com/user/emails',{headers:h})).json();email=(es.find(e=>e.primary)||es[0]||{}).email;}}
else{const payload=JSON.parse(Buffer.from(tok.id_token.split('.')[1],'base64url').toString());email=payload.email;pid=payload.sub;name=email?email.split('@')[0]:'Apple user';}
if(!email)throw new Error('email');email=email.toLowerCase();const db=readDb();db.users=db.users||[];let user=db.users.find(u=>u.email===email);if(!user){user={id:crypto.randomUUID(),email,name:name||email.split('@')[0],passwordHash:'',providers:{},createdAt:Date.now()};db.users.push(user);}user.providers=user.providers||{};user.providers[provider]=pid;startSession(req,res,db,user);res.writeHead(302,{Location:'/'});return res.end();}catch(e){res.writeHead(302,{Location:'/?oauth=failed'});return res.end();}}
async function handleChats(req, res) {
  const user = sessionUser(req, readDb()); if (!user) { await drainRequest(req); return sendJson(res, 401, { error: 'Sign in required' }); }
  if (req.method === 'GET') return sendJson(res, 200, { chats: (readDb().chats || []).filter(c => c.owner === user.id) });
  if (req.method === 'DELETE') { const id = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.replace(/^\/api\/chats\/?/, '')); const db = readDb(); const i = db.chats.findIndex(c => c.id === id && c.owner === user.id); if (i < 0) return sendJson(res, 404, { error: 'Chat not found' }); db.chats.splice(i, 1); writeDb(db); return sendJson(res, 200, { ok: true, id }); }
  if (req.method === 'POST') {
    let chat;
    try { chat = JSON.parse(await readBody(req)); }
    catch (e) { return sendJson(res, e.status || 400, { error: e.status === 413 ? 'Payload too large' : 'Invalid JSON body' }); }
    const db = readDb();
    if (!chat || typeof chat !== 'object' || Array.isArray(chat) || Object.keys(chat).some(k => !['id', 'messages', 'title'].includes(k)) || typeof chat.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(chat.id) || !Array.isArray(chat.messages) || chat.messages.some(m => typeof m !== 'string' && (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.role !== 'string' || typeof m.content !== 'string')) || (chat.title !== undefined && typeof chat.title !== 'string')) return sendJson(res, 400, { error: 'Invalid chat payload' });
    chat.owner = user.id; chat.updatedAt = new Date().toISOString();
    const i = db.chats.findIndex(c => c.id === chat.id && c.owner === user.id);
    if (i >= 0) db.chats[i] = chat; else db.chats.push(chat);
    writeDb(db);
    return sendJson(res, 200, { ok: true, id: chat.id });
  }
  await drainRequest(req); return sendJson(res, 405, { error: 'Method not allowed' });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.normalize(path.join(ROOT, rel));
  const segments = rel.split('/');
  const blocked = segments.some(part => part.startsWith('.') || ['data', 'tests', 'node_modules', '__pycache__', 'server.js', 'server.py', 'package.json', 'package-lock.json'].includes(part));
  const allowedExt = ['.html', '.css', '.js', '.json', '.md', '.txt', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp'].includes(path.extname(rel).toLowerCase());
  if (!(filePath === ROOT || filePath.startsWith(ROOT + path.sep)) || blocked || !allowedExt) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, app: 'battery', time: new Date().toISOString() });
    if (url.pathname === '/api/proxy' && req.method !== 'POST') { await drainRequest(req); return sendJson(res, 405, { error: 'Method not allowed' }); }
    if (url.pathname === '/api/proxy') return await handleProxy(req, res);
    if (url.pathname.startsWith('/api/auth/oauth/')) return await handleOAuth(req, res, url);
    if (url.pathname.startsWith('/api/auth/')) return await handleAuth(req, res, url);
    if (url.pathname === '/api/chats' || url.pathname.startsWith('/api/chats/')) return await handleChats(req, res);
    if (url.pathname.startsWith('/api/')) { await drainRequest(req); return sendJson(res, 404, { error: 'Not found' }); }
    if (req.method === 'GET') return serveStatic(req, res, url.pathname);
    await drainRequest(req); return sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error: ' + e.message }); else res.end();
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Battery band ho raha hai. Bye Boss.');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('unhandledRejection', err => { console.error('Unhandled rejection:', err); });
process.on('uncaughtException', err => { console.error('Uncaught exception:', err); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.headersTimeout = 66000;
server.requestTimeout = 130000;
server.keepAliveTimeout = 65000;
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) { console.error('Invalid PORT'); process.exit(1); }
server.on('error', err => { console.error('Server error: ' + err.message); process.exit(1); });
server.listen(PORT, HOST, () => {
  const address = server.address();
  console.log('Battery running at http://' + HOST + ':' + address.port);
  const keys = Object.values(PROVIDER_HOSTS).filter(pr => process.env[pr.env]).length;
  console.log(keys ? keys + ' provider key(s) loaded from .env (server-side, safe)' : 'No .env keys yet - copy .env.example to .env and add your key');
});
