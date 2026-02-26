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
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    body TEXT,
    file_name TEXT,
    file_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);
});

app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use('/uploads', express.static(uploadDir));
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadDir),
  filename: (_, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/\s+/g,'_')}`)
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

function auth(req, res, next) {
  const token = req.cookies.token || req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'no_token' });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(401).json({ error: 'bad_token' }); }
}

app.post('/api/register', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password || password.length < 6) return res.status(400).json({ error: 'invalid_input' });
  const hash = bcrypt.hashSync(password, 10);
  db.run('INSERT INTO users(email,password_hash) VALUES(?,?)', [email.trim().toLowerCase(), hash], function(err){
    if (err) return res.status(400).json({ error: 'email_exists' });
    const token = jwt.sign({ id: this.lastID, email }, JWT_SECRET, { expiresIn: '30d' });
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
    res.json({ ok: true });
  });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  db.get('SELECT * FROM users WHERE email=?', [String(email||'').trim().toLowerCase()], (err, row) => {
    if (err || !row) return res.status(400).json({ error: 'bad_credentials' });
    if (!bcrypt.compareSync(password || '', row.password_hash)) return res.status(400).json({ error: 'bad_credentials' });
    const token = jwt.sign({ id: row.id, email: row.email }, JWT_SECRET, { expiresIn: '30d' });
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
    res.json({ ok: true });
  });
});

app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));
app.get('/api/messages', auth, (_, res) => {
  db.all(`SELECT m.id,m.type,m.body,m.file_name,m.file_path,m.created_at,u.email
          FROM messages m JOIN users u ON u.id=m.user_id
          ORDER BY m.id DESC LIMIT 100`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'db_error' });
    res.json({ items: rows.reverse() });
  });
});

app.post('/api/messages', auth, (req, res) => {
  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'empty' });
  db.run('INSERT INTO messages(user_id,type,body) VALUES(?,?,?)', [req.user.id, 'text', body], function(err){
    if (err) return res.status(500).json({ error: 'db_error' });
    db.get(`SELECT m.id,m.type,m.body,m.file_name,m.file_path,m.created_at,u.email
            FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?`, [this.lastID], (e, msg)=>{
      if (e) return res.status(500).json({ error: 'db_error' });
      io.emit('new_message', msg);
      res.json({ ok: true, item: msg });
    });
  });
});

app.post('/api/upload', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  db.run('INSERT INTO messages(user_id,type,file_name,file_path) VALUES(?,?,?,?)',
    [req.user.id, 'file', req.file.originalname, `/uploads/${req.file.filename}`], function(err){
      if (err) return res.status(500).json({ error: 'db_error' });
      db.get(`SELECT m.id,m.type,m.body,m.file_name,m.file_path,m.created_at,u.email
              FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?`, [this.lastID], (e, msg)=>{
        if (e) return res.status(500).json({ error: 'db_error' });
        io.emit('new_message', msg);
        res.json({ ok: true, item: msg });
      });
    });
});

io.on('connection', () => {});
server.listen(PORT, '0.0.0.0', () => console.log(`family-chat on ${PORT}`));
