const $ = (id) => document.getElementById(id);

const state = {
  me: null,
  chats: [],
  contacts: [],
  currentChatId: null,
  socket: null,
};

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (m) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}

async function api(url, options = {}) {
  const res = await fetch(url, { credentials: 'include', ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw data;
  return data;
}

function notify(msg) { alert(msg); }

function renderAuth(isAuth) {
  $('authView').style.display = isAuth ? 'none' : 'block';
  $('appView').style.display = isAuth ? 'grid' : 'none';
  $('logoutBtn').style.display = isAuth ? 'inline-block' : 'none';
}

function renderMe() {
  $('currentUser').textContent = state.me ? state.me.email : 'Гость';
}

function renderChats() {
  const box = $('chatList');
  box.innerHTML = '';
  for (const chat of state.chats) {
    const d = document.createElement('div');
    d.className = `chat-item ${chat.id === state.currentChatId ? 'active' : ''}`;
    const last = chat.last_type === 'file' ? '📎 Файл' : (chat.last_body || 'Диалог без сообщений');
    d.innerHTML = `<div><b>${esc(chat.peer_email || 'Личный чат')}</b></div><small>${esc(last)}</small>`;
    d.onclick = () => openChat(chat.id, chat.peer_email);
    box.appendChild(d);
  }
  if (!state.chats.length) box.innerHTML = '<div class="meta">Пока нет чатов</div>';
}

function renderSearch(items) {
  const box = $('searchResults');
  box.innerHTML = '';
  for (const u of items) {
    const d = document.createElement('div');
    d.className = 'user-item';
    d.innerHTML = `<div>${esc(u.email)}</div><small>Нажмите чтобы добавить в контакты</small>`;
    d.onclick = async () => {
      try {
        await api('/api/contacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: u.email })
        });
        notify('Контакт добавлен');
        await refreshAll();
      } catch (e) { notify(e.error || 'Ошибка добавления'); }
    };
    box.appendChild(d);
  }
}

function messageHtml(m) {
  const mine = m.user_id === state.me.id;
  const body = m.type === 'file'
    ? `📎 <a target="_blank" href="/api/messages/${m.id}/file">${esc(m.file_name || 'file')}</a>`
    : esc(m.body);
  return `<div class="message ${mine ? 'me' : ''}">
    <div class="meta"><b>${esc(m.email)}</b> · ${esc(m.created_at || '')}</div>
    <div>${body}</div>
  </div>`;
}

async function openChat(chatId, peerEmail = '') {
  state.currentChatId = chatId;
  $('chatHeader').textContent = peerEmail ? `Чат с ${peerEmail}` : `Чат #${chatId}`;
  renderChats();
  const r = await api(`/api/chats/${chatId}/messages`);
  $('messages').innerHTML = r.items.map(messageHtml).join('');
  $('messages').scrollTop = $('messages').scrollHeight;
}

async function sendMessage() {
  const body = $('messageInput').value.trim();
  if (!body || !state.currentChatId) return;
  try {
    await api(`/api/chats/${state.currentChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body })
    });
    $('messageInput').value = '';
  } catch (e) { notify(e.error || 'Ошибка отправки'); }
}

async function sendFile() {
  const f = $('fileInput').files[0];
  if (!f || !state.currentChatId) return;
  const fd = new FormData();
  fd.append('file', f);
  try {
    await api(`/api/chats/${state.currentChatId}/upload`, { method: 'POST', body: fd });
    $('fileInput').value = '';
  } catch (e) { notify(e.error || 'Ошибка файла'); }
}

async function createDirectByEmail(email) {
  try {
    await api('/api/contacts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
    });
    const contacts = await api('/api/contacts');
    const found = contacts.items.find(c => c.email === email);
    if (!found) return;
    const chat = await api('/api/chats/direct', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contact_user_id: found.id })
    });
    await refreshAll();
    await openChat(chat.chat_id, email);
  } catch (e) { notify(e.error || 'Ошибка создания чата'); }
}

async function refreshAll() {
  const [chats] = await Promise.all([
    api('/api/chats')
  ]);
  state.chats = chats.items;
  renderChats();
}

function connectSocket() {
  if (state.socket) state.socket.close();
  state.socket = io({ transports: ['websocket', 'polling'] });
  state.socket.on('new_message', (msg) => {
    refreshAll().catch(() => {});
    if (msg.chat_id !== state.currentChatId) return;
    $('messages').insertAdjacentHTML('beforeend', messageHtml(msg));
    $('messages').scrollTop = $('messages').scrollHeight;
  });
}

async function boot() {
  try {
    const me = await api('/api/me');
    state.me = me.user;
    renderAuth(true);
    renderMe();
    await refreshAll();
    connectSocket();
    if (state.chats[0]) openChat(state.chats[0].id, state.chats[0].peer_email || '');
  } catch {
    renderAuth(false);
    renderMe();
  }
}

$('registerBtn').onclick = async () => {
  try {
    await api('/api/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: $('email').value, password: $('password').value })
    });
    await boot();
  } catch (e) { notify(e.error || 'Ошибка регистрации'); }
};

$('loginBtn').onclick = async () => {
  try {
    await api('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: $('email').value, password: $('password').value })
    });
    await boot();
  } catch (e) { notify(e.error || 'Ошибка входа'); }
};

$('logoutBtn').onclick = async () => {
  try {
    await api('/api/logout', { method: 'POST' });
  } finally {
    location.reload();
  }
};

$('addContactBtn').onclick = async () => {
  const email = $('contactEmail').value.trim();
  if (!email) return;
  await createDirectByEmail(email);
  $('contactEmail').value = '';
};

$('searchInput').oninput = async (e) => {
  const q = e.target.value.trim();
  if (q.length < 2) return $('searchResults').innerHTML = '';
  try {
    const r = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
    renderSearch(r.items);
  } catch {}
};

$('sendBtn').onclick = sendMessage;
$('messageInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendMessage();
});
$('uploadBtn').onclick = sendFile;

document.querySelectorAll('.emoji').forEach((b) => {
  b.onclick = () => {
    $('messageInput').value += b.dataset.e;
    $('messageInput').focus();
  };
});

boot();