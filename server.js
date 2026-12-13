const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'zdjkzup9',
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const PORT = process.env.PORT || 8080;
const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

app.get('/', (req, res) => res.send('Chat server running'));

app.post('/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  const isAudio = (req.file.mimetype || '').startsWith('audio');
  const stream = cloudinary.uploader.upload_stream(
    { resource_type: isAudio ? 'video' : 'image', folder: 'chat_uploads' },
    (err, result) => {
      if (err) return res.status(500).json({ error: 'upload failed' });
      res.json({ url: result.secure_url });
    }
  );
  stream.end(req.file.buffer);
});

app.use(express.json());

const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');

const pendingSignups = {};

function sendCode(email, code) {
  return fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      sender: { name: 'Chat App', email: process.env.MAIL_FROM },
      to: [{ email }],
      subject: 'Your Chat verification code',
      textContent: 'Your verification code is: ' + code
    })
  }).then(r => { if (!r.ok) throw new Error('mail failed ' + r.status); });
}

const { Pool } = require('pg');
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
let dbReady = false;
function dbSave(name, obj) {
  pool.query('INSERT INTO store (name, data) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET data = $2', [name, JSON.stringify(obj)]).catch(e => console.log('db save error', e.message));
}
async function dbLoad(name) {
  const r = await pool.query('SELECT data FROM store WHERE name = $1', [name]);
  return r.rows.length ? r.rows[0].data : null;
}
const crypto = require('crypto');
const USERS_FILE = path.join(__dirname, 'users.json');
let users = {};
try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (e) {}
function saveUsers() { if (dbReady) dbSave('users', users); else fs.writeFileSync(USERS_FILE, JSON.stringify(users)); }

const tokens = {};

app.post('/register/start', async (req, res) => {
  const u = String(req.body.username || '').toLowerCase().trim();
  const email = String(req.body.email || '').toLowerCase().trim();
  const p = String(req.body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(u)) return res.status(400).json({ error: 'invalid username' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'invalid email' });
  if (p.length < 4) return res.status(400).json({ error: 'password too short' });
  if (users[u]) return res.status(409).json({ error: 'username taken' });
  const code = String(Math.floor(100000 + Math.random() * 900000));
  pendingSignups[email] = { username: u, email, hash: bcrypt.hashSync(p, 8), code, expires: Date.now() + 10 * 60000 };
  try {
    await sendCode(email, code);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'could not send email' });
  }
});

app.post('/register/verify', (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();
  const code = String(req.body.code || '').trim();
  const pending = pendingSignups[email];
  if (!pending || pending.expires < Date.now()) return res.status(400).json({ error: 'code expired' });
  if (pending.code !== code) return res.status(400).json({ error: 'wrong code' });
  users[pending.username] = { hash: pending.hash, email: pending.email };
  saveUsers();
  delete pendingSignups[email];
  const token = crypto.randomBytes(16).toString('hex');
  tokens[token] = pending.username; if (dbReady) dbSave('tokens', tokens);
  res.json({ token, username: pending.username });
});

app.post('/login', (req, res) => {
  const u = String(req.body.username || '').toLowerCase().trim();
  const p = String(req.body.password || '');
  const rec = users[u];
  if (!rec || !bcrypt.compareSync(p, rec.hash)) return res.status(401).json({ error: 'invalid credentials' });
  const token = crypto.randomBytes(16).toString('hex');
  tokens[token] = u; if (dbReady) dbSave('tokens', tokens);
  res.json({ token, username: u });
});

const PROFILE_FILE = path.join(__dirname, 'profiles.json');
let profiles = {};
try { profiles = JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8')); } catch (e) {}

function saveProfiles() {
  if (dbReady) dbSave('profiles', profiles); else fs.writeFileSync(PROFILE_FILE, JSON.stringify(profiles));
}

app.get('/profile/:user', (req, res) => {
  const u = req.params.user.toLowerCase();
  res.json(profiles[u] || { name: u, status: '', avatarUrl: '' });
});

app.post('/profile/:user', (req, res) => {
  const u = req.params.user.toLowerCase();
  const cur = profiles[u] || {};
  profiles[u] = {
    name: req.body.name != null ? String(req.body.name).slice(0, 40) : cur.name || u,
    status: req.body.status != null ? String(req.body.status).slice(0, 100) : cur.status || '',
    avatarUrl: req.body.avatarUrl != null ? String(req.body.avatarUrl) : cur.avatarUrl || ''
  };
  saveProfiles();
  res.json(profiles[u]);
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});
const online = {};
const queue = {};
const lastSeen = {};

const GROUPS_FILE = path.join(__dirname, 'groups.json');
let groups = {};
try { groups = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')); } catch (e) {}
function saveGroups() { if (dbReady) dbSave('groups', groups); else fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups)); }

app.post('/group/create', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const creator = String(req.body.creator || '').toLowerCase();
  const members = (req.body.members || []).map(m => String(m).toLowerCase());
  if (!name || !creator) return res.status(400).json({ error: 'missing fields' });
  const id = 'g_' + crypto.randomBytes(6).toString('hex');
  const allMembers = Array.from(new Set([creator, ...members]));
  groups[id] = { id, name, description: '', photoUrl: '', creator, admins: [creator], members: allMembers, createdAt: Date.now() };
  saveGroups();
  res.json(groups[id]);
});

app.post('/group/:id/update', (req, res) => {
  const g = groups[req.params.id];
  if (!g) return res.status(404).json({ error: 'not found' });
  ensureGroupDefaults(g);
  const requester = String(req.body.requester || '').toLowerCase();
  if (!g.admins.includes(requester)) return res.status(403).json({ error: 'not an admin' });
  if (req.body.name != null) g.name = String(req.body.name).trim().slice(0, 40);
  if (req.body.description != null) g.description = String(req.body.description).slice(0, 200);
  if (req.body.photoUrl != null) g.photoUrl = String(req.body.photoUrl);
  saveGroups();
  res.json(g);
});

app.post('/group/:id/remove', (req, res) => {
  const g = groups[req.params.id];
  if (!g) return res.status(404).json({ error: 'not found' });
  ensureGroupDefaults(g);
  const requester = String(req.body.requester || '').toLowerCase();
  const who = String(req.body.username || '').toLowerCase();
  if (!g.admins.includes(requester)) return res.status(403).json({ error: 'not an admin' });
  g.members = g.members.filter(m => m !== who);
  g.admins = g.admins.filter(m => m !== who);
  saveGroups();
  res.json(g);
});

function ensureGroupDefaults(g) {
  if (!g.admins) g.admins = [g.creator];
  if (g.description == null) g.description = '';
  if (g.photoUrl == null) g.photoUrl = '';
  return g;
}

app.get('/group/:id', (req, res) => {
  const g = groups[req.params.id];
  if (!g) return res.status(404).json({ error: 'not found' });
  res.json(ensureGroupDefaults(g));
});

app.get('/groups/:user', (req, res) => {
  const u = req.params.user.toLowerCase();
  const list = Object.values(groups).filter(g => g.members.includes(u));
  res.json(list);
});

app.post('/group/:id/add', (req, res) => {
  const g = groups[req.params.id];
  if (!g) return res.status(404).json({ error: 'not found' });
  const who = String(req.body.username || '').toLowerCase();
  if (who && !g.members.includes(who)) g.members.push(who);
  saveGroups();
  res.json(g);
});

function tell(user, obj) {
  const w = online[user];
  if (w && w.readyState === 1) {
    w.send(JSON.stringify(obj));
  } else if (obj.type === 'edit' || obj.type === 'delete' || obj.type === 'reaction' || obj.type === 'status') {
    (queue[user] = queue[user] || []).push(obj);
  }
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw); } catch { return; }

    if (d.type === 'login' && d.user && d.token) {
      const claimedUser = String(d.user).toLowerCase();
      const tokenUser = tokens[d.token];
      if (!tokenUser || tokenUser !== claimedUser) {
        ws.send(JSON.stringify({ type: 'auth_error' }));
        return;
      }
      ws.user = claimedUser;
      online[ws.user] = ws;
      ws.send(JSON.stringify({ type: 'ok' }));
      (queue[ws.user] || []).forEach(m => { ws.send(JSON.stringify(m)); if (m.type === 'msg' && m.from) tell(m.from, { type: 'status', to: ws.user, state: 'delivered', id: m.id }); });
      queue[ws.user] = [];
    } else if (d.type === 'msg' && ws.user && d.to) {
      const to = String(d.to).toLowerCase();
      const m = {
        type: 'msg',
        from: ws.user,
        text: d.text ? String(d.text) : '',
        imageUrl: d.imageUrl ? String(d.imageUrl) : null,
        audioUrl: d.audioUrl ? String(d.audioUrl) : null,
        replyText: d.replyText ? String(d.replyText) : null,
        replyByMe: !!d.replyByMe,
        time: Date.now(),
        id: d.id
      };
      if (online[to] && online[to].readyState === 1) {
        online[to].send(JSON.stringify(m));
        tell(ws.user, { type: 'status', to, state: 'delivered', id: d.id });
      } else {
        (queue[to] = queue[to] || []).push(m);
      }
    } else if (d.type === 'typing' && ws.user && d.to) {
      tell(String(d.to).toLowerCase(), { type: 'typing', from: ws.user });
    } else if (d.type === 'read' && ws.user && d.to) {
      tell(String(d.to).toLowerCase(), { type: 'status', to: ws.user, state: 'read', id: d.id });
    } else if (d.type === 'delete' && ws.user && d.to && d.id) {
      tell(String(d.to).toLowerCase(), { type: 'delete', from: ws.user, id: d.id });
    } else if (d.type === 'edit' && ws.user && d.to && d.id && d.text != null) {
      tell(String(d.to).toLowerCase(), { type: 'edit', from: ws.user, id: d.id, text: String(d.text) });
    } else if (d.type === 'reaction' && ws.user && d.to && d.id && d.emoji != null) {
      tell(String(d.to).toLowerCase(), { type: 'reaction', from: ws.user, id: d.id, emoji: String(d.emoji) });
    } else if (d.type === 'group_msg' && ws.user && d.groupId) {
      const g = groups[d.groupId];
      if (g && g.members.includes(ws.user)) {
        const m = {
          type: 'group_msg',
          groupId: d.groupId,
          from: ws.user,
          text: d.text ? String(d.text) : '',
          imageUrl: d.imageUrl ? String(d.imageUrl) : null,
          audioUrl: d.audioUrl ? String(d.audioUrl) : null,
          time: Date.now(),
          id: d.id
        };
        g.members.forEach(function(member) {
          if (member !== ws.user) tell(member, m);
        });
      }
    } else if (d.type === 'ping' && d.to) {
      const target = String(d.to).toLowerCase();
      tell(target, { type: 'presence' });
      const isOn = !!(online[target]);
      ws.send(JSON.stringify({ type: 'presence_reply', online: isOn, lastSeen: isOn ? null : (lastSeen[target] || null) }));
    }
  });

  ws.on('close', () => {
    if (ws.user && online[ws.user] === ws) {
      delete online[ws.user];
      lastSeen[ws.user] = Date.now();
    }
  });
});

(async () => {
  if (pool) {
    try {
      await pool.query('CREATE TABLE IF NOT EXISTS store (name text PRIMARY KEY, data jsonb NOT NULL)');
      const u = await dbLoad('users'); if (u) users = u; else dbSave('users', users);
      const p = await dbLoad('profiles'); if (p) profiles = p; else dbSave('profiles', profiles);
      const g = await dbLoad('groups'); if (g) groups = g; else dbSave('groups', groups);
      const t = await dbLoad('tokens'); if (t) Object.assign(tokens, t);
      dbReady = true;
      console.log('database ready');
    } catch (e) { console.log('database error, using files', e.message); }
  }
  server.listen(PORT, () => console.log('Server running on port ' + PORT));
})();
