const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3210;
const JWT_SECRET = process.env.JWT_SECRET || 'family-chat-secret-change-me';

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const db = new sqlite3.Database(path.join(__dirname, 'chat.db'));

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}
function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}
function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

async function migrate() {
  await run('PRAGMA foreign_keys = ON');

  await run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  await run(`CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    contact_user_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, contact_user_id),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(contact_user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  await run(`CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'direct',
    created_by INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE CASCADE
  )`);

  await run(`CREATE TABLE IF NOT EXISTS chat_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, user_id),
    FOREIGN KEY(chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  const m = await all(`PRAGMA table_info(messages)`);
  if (!m.length || !m.some(c => c.name === 'chat_id')) {
    await run(`DROP TABLE IF EXISTS messages`);
  }

  await run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    body TEXT,
    file_name TEXT,
    file_disk_name TEXT,
    mime_type TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  await run('CREATE INDEX IF NOT EXISTS idx_contacts_user ON contacts(user_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id)');
}

app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadDir),
  filename: (_, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

function extractToken(req) {
  return req.cookies.token || req.headers.authorization?.replace('Bearer ', '');
}

function auth(req, res, next) {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: 'no_token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'bad_token' });
  }
}

async function userInChat(userId, chatId) {
  const row = await get('SELECT 1 FROM chat_members WHERE chat_id=? AND user_id=?', [chatId, userId]);
  return !!row;
}

async function directChatBetween(a, b) {
  return get(`SELECT c.id
    FROM chats c
    JOIN chat_members m1 ON m1.chat_id = c.id AND m1.user_id = ?
    JOIN chat_members m2 ON m2.chat_id = c.id AND m2.user_id = ?
    WHERE c.type='direct'
    LIMIT 1`, [a, b]);
}

async function chatList(userId) {
  return all(`SELECT c.id, c.type, c.created_at,
      u.id AS peer_id,
      u.email AS peer_email,
      lm.body AS last_body,
      lm.type AS last_type,
      lm.created_at AS last_at
    FROM chats c
    JOIN chat_members me ON me.chat_id = c.id AND me.user_id = ?
    LEFT JOIN chat_members other ON other.chat_id = c.id AND other.user_id != ?
    LEFT JOIN users u ON u.id = other.user_id
    LEFT JOIN messages lm ON lm.id = (
      SELECT id FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1
    )
    ORDER BY COALESCE(lm.id, c.id) DESC`, [userId, userId]);
}

async function messageRow(messageId) {
  return get(`SELECT m.id, m.chat_id, m.user_id, m.type, m.body, m.file_name, m.mime_type, m.created_at, u.email
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.id = ?`, [messageId]);
}

function issueToken(res, user) {
  const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
}

app.post('/api/register', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 6) return res.status(400).json({ error: 'invalid_input' });

    const hash = bcrypt.hashSync(password, 10);
    const r = await run('INSERT INTO users(email,password_hash) VALUES(?,?)', [email, hash]);
    issueToken(res, { id: r.lastID, email });
    res.json({ ok: true, user: { id: r.lastID, email } });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(400).json({ error: 'email_exists' });
    res.status(500).json({ error: 'db_error' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const row = await get('SELECT * FROM users WHERE email=?', [email]);
    if (!row || !bcrypt.compareSync(password, row.password_hash)) return res.status(400).json({ error: 'bad_credentials' });
    issueToken(res, row);
    res.json({ ok: true, user: { id: row.id, email: row.email } });
  } catch {
    res.status(500).json({ error: 'db_error' });
  }
});

app.post('/api/logout', auth, (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

app.get('/api/me', auth, async (req, res) => {
  const me = await get('SELECT id,email,created_at FROM users WHERE id=?', [req.user.id]);
  res.json({ user: me });
});

app.get('/api/users/search', auth, async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json({ items: [] });
  const users = await all('SELECT id,email FROM users WHERE email LIKE ? AND id != ? ORDER BY email LIMIT 20', [`%${q}%`, req.user.id]);
  res.json({ items: users });
});

app.get('/api/contacts', auth, async (req, res) => {
  const items = await all(`SELECT c.contact_user_id AS id, u.email, c.created_at
    FROM contacts c JOIN users u ON u.id = c.contact_user_id
    WHERE c.user_id = ? ORDER BY u.email`, [req.user.id]);
  res.json({ items });
});

app.post('/api/contacts', auth, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const other = await get('SELECT id,email FROM users WHERE email=?', [email]);
    if (!other) return res.status(404).json({ error: 'user_not_found' });
    if (other.id === req.user.id) return res.status(400).json({ error: 'self_not_allowed' });

    await run('INSERT OR IGNORE INTO contacts(user_id, contact_user_id) VALUES(?,?)', [req.user.id, other.id]);
    await run('INSERT OR IGNORE INTO contacts(user_id, contact_user_id) VALUES(?,?)', [other.id, req.user.id]);
    res.json({ ok: true, contact: other });
  } catch {
    res.status(500).json({ error: 'db_error' });
  }
});

app.get('/api/chats', auth, async (req, res) => {
  const items = await chatList(req.user.id);
  res.json({ items });
});

app.post('/api/chats/direct', auth, async (req, res) => {
  try {
    const contactId = Number(req.body?.contact_user_id);
    if (!contactId) return res.status(400).json({ error: 'invalid_contact' });

    const c = await get('SELECT 1 FROM contacts WHERE user_id=? AND contact_user_id=?', [req.user.id, contactId]);
    if (!c) return res.status(403).json({ error: 'contact_required' });

    const existing = await directChatBetween(req.user.id, contactId);
    if (existing) return res.json({ ok: true, chat_id: existing.id, existing: true });

    const chat = await run('INSERT INTO chats(type, created_by) VALUES(?,?)', ['direct', req.user.id]);
    await run('INSERT INTO chat_members(chat_id,user_id) VALUES(?,?)', [chat.lastID, req.user.id]);
    await run('INSERT INTO chat_members(chat_id,user_id) VALUES(?,?)', [chat.lastID, contactId]);
    res.json({ ok: true, chat_id: chat.lastID, existing: false });
  } catch {
    res.status(500).json({ error: 'db_error' });
  }
});

app.get('/api/chats/:chatId/messages', auth, async (req, res) => {
  const chatId = Number(req.params.chatId);
  if (!(await userInChat(req.user.id, chatId))) return res.status(403).json({ error: 'forbidden' });

  const items = await all(`SELECT m.id,m.chat_id,m.type,m.body,m.file_name,m.mime_type,m.created_at,u.email,m.user_id
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.chat_id = ? ORDER BY m.id DESC LIMIT 200`, [chatId]);
  res.json({ items: items.reverse() });
});

app.post('/api/chats/:chatId/messages', auth, async (req, res) => {
  try {
    const chatId = Number(req.params.chatId);
    if (!(await userInChat(req.user.id, chatId))) return res.status(403).json({ error: 'forbidden' });
    const body = String(req.body?.body || '').trim();
    if (!body) return res.status(400).json({ error: 'empty' });

    const r = await run('INSERT INTO messages(chat_id,user_id,type,body) VALUES(?,?,?,?)', [chatId, req.user.id, 'text', body]);
    const msg = await messageRow(r.lastID);
    io.to(`chat:${chatId}`).emit('new_message', msg);
    res.json({ ok: true, item: msg });
  } catch {
    res.status(500).json({ error: 'db_error' });
  }
});

app.post('/api/chats/:chatId/upload', auth, upload.single('file'), async (req, res) => {
  try {
    const chatId = Number(req.params.chatId);
    if (!(await userInChat(req.user.id, chatId))) return res.status(403).json({ error: 'forbidden' });
    if (!req.file) return res.status(400).json({ error: 'no_file' });

    const r = await run(
      'INSERT INTO messages(chat_id,user_id,type,file_name,file_disk_name,mime_type) VALUES(?,?,?,?,?,?)',
      [chatId, req.user.id, 'file', req.file.originalname, req.file.filename, req.file.mimetype || 'application/octet-stream']
    );

    const msg = await messageRow(r.lastID);
    io.to(`chat:${chatId}`).emit('new_message', msg);
    res.json({ ok: true, item: msg });
  } catch {
    res.status(500).json({ error: 'db_error' });
  }
});

app.get('/api/messages/:messageId/file', auth, async (req, res) => {
  const messageId = Number(req.params.messageId);
  const msg = await get('SELECT id,chat_id,file_name,file_disk_name,mime_type FROM messages WHERE id=? AND type="file"', [messageId]);
  if (!msg) return res.status(404).json({ error: 'not_found' });
  if (!(await userInChat(req.user.id, msg.chat_id))) return res.status(403).json({ error: 'forbidden' });

  const filePath = path.join(uploadDir, msg.file_disk_name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'file_not_found' });
  res.setHeader('Content-Type', msg.mime_type || 'application/octet-stream');
  res.download(filePath, msg.file_name);
});

io.use((socket, next) => {
  try {
    const rawCookie = socket.handshake.headers.cookie || '';
    const token = rawCookie
      .split(';')
      .map(v => v.trim())
      .find(v => v.startsWith('token='))
      ?.slice('token='.length);
    if (!token) return next(new Error('unauthorized'));
    socket.user = jwt.verify(decodeURIComponent(token), JWT_SECRET);
    return next();
  } catch {
    return next(new Error('unauthorized'));
  }
});

io.on('connection', async (socket) => {
  try {
    const chats = await all('SELECT chat_id FROM chat_members WHERE user_id=?', [socket.user.id]);
    chats.forEach(c => socket.join(`chat:${c.chat_id}`));
  } catch {}
});

migrate().then(() => {
  server.listen(PORT, '0.0.0.0', () => console.log(`family-chat on ${PORT}`));
}).catch((e) => {
  console.error('Migration failed', e);
  process.exit(1);
});