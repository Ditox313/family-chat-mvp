const $ = (id) => document.getElementById(id);

const state = {
  me: null,
  chats: [],
  contacts: [],
  currentChatId: null,
  currentContactId: null,
  socket: null,
  loadingChat: false,
  chatError: null,
  lastOpenRequest: null,
};

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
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

function setMessagesStatus(type, message, canRetry = false) {
  const box = $('messages');
  box.classList.remove('is-loading', 'is-error', 'is-empty');
  if (!type) {
    box.innerHTML = '';
    return;
  }
  box.classList.add(type === 'loading' ? 'is-loading' : type === 'error' ? 'is-error' : 'is-empty');
  box.innerHTML = `<div class="messages-state">
    <div>${esc(message)}</div>
    ${canRetry ? '<button id="retryOpenChatBtn" class="btn">Повторить</button>' : ''}
  </div>`;
  const retryBtn = $('retryOpenChatBtn');
  if (retryBtn) retryBtn.onclick = retryLastOpen;
}

function renderChats() {
  const box = $('chatList');
  box.innerHTML = '';
  for (const chat of state.chats) {
    const d = document.createElement('div');
    d.className = `chat-item ${chat.id === state.currentChatId ? 'active' : ''}`;
    const last = chat.last_type === 'file' ? '📎 Файл' : (chat.last_body || 'Диалог без сообщений');
    d.innerHTML = `<div><b>${esc(chat.peer_email || 'Личный чат')}</b></div><small>${esc(last)}</small>`;
    d.onclick = () => openChat(chat.id, chat.peer_email, { contactId: chat.peer_id || null });
    box.appendChild(d);
  }
  if (!state.chats.length) box.innerHTML = '<div class="meta">Пока нет чатов</div>';
}

function renderContacts() {
  const box = $('contactList');
  box.innerHTML = '';
  for (const c of state.contacts) {
    const d = document.createElement('div');
    const active = c.id === state.currentContactId;
    d.className = `user-item contact-item ${active ? 'active' : ''}`;
    d.innerHTML = `<div><b>${esc(c.email)}</b></div><small>Открыть личный чат</small>`;
    d.onclick = () => openDirectByContact(c);
    box.appendChild(d);
  }
  if (!state.contacts.length) box.innerHTML = '<div class="meta">Контактов пока нет</div>';
}

function renderSearch(items) {
  const box = $('searchResults');
  box.innerHTML = '';
  for (const u of items) {
    const d = document.createElement('div');
    d.className = 'user-item';
    d.innerHTML = `<div>${esc(u.email)}</div><small>Добавить и открыть чат</small>`;
    d.onclick = async () => {
      try {
        await addContactByEmail(u.email);
        const contact = state.contacts.find((c) => c.email === u.email);
        if (contact) await openDirectByContact(contact);
      } catch (e) {
        notify(e.error || 'Ошибка добавления');
      }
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

async function ensureDirectChat(contactId) {
  const chat = await api('/api/chats/direct', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact_user_id: contactId })
  });
  return chat.chat_id;
}

async function openDirectByContact(contact) {
  state.currentContactId = contact.id;
  state.chatError = null;
  renderContacts();
  $('chatHeader').textContent = `Чат с ${contact.email}`;
  setMessagesStatus('loading', 'Открываем личный чат...');

  state.lastOpenRequest = async () => openDirectByContact(contact);

  try {
    const chatId = await ensureDirectChat(contact.id);
    await refreshAll();
    await openChat(chatId, contact.email, { contactId: contact.id, preserveLastRequest: true });
  } catch (e) {
    state.chatError = e?.error || 'Не удалось открыть чат';
    setMessagesStatus('error', `Не удалось открыть чат: ${state.chatError}`, true);
  }
}

async function openChat(chatId, peerEmail = '', options = {}) {
  const { contactId = null, preserveLastRequest = false } = options;
  state.currentChatId = chatId;
  state.currentContactId = contactId;
  state.loadingChat = true;
  state.chatError = null;
  if (!preserveLastRequest) {
    state.lastOpenRequest = async () => openChat(chatId, peerEmail, { contactId, preserveLastRequest: true });
  }

  $('chatHeader').textContent = peerEmail ? `Чат с ${peerEmail}` : `Чат #${chatId}`;
  renderContacts();
  renderChats();
  setMessagesStatus('loading', 'Загружаем историю сообщений...');

  try {
    const r = await api(`/api/chats/${chatId}/messages`);
    if (!r.items.length) {
      setMessagesStatus('empty', 'Сообщений пока нет. Напишите первое сообщение.');
    } else {
      $('messages').classList.remove('is-loading', 'is-error', 'is-empty');
      $('messages').innerHTML = r.items.map(messageHtml).join('');
    }
    $('messages').scrollTop = $('messages').scrollHeight;
  } catch (e) {
    state.chatError = e?.error || 'Ошибка загрузки истории';
    setMessagesStatus('error', `Не удалось загрузить сообщения: ${state.chatError}`, true);
  } finally {
    state.loadingChat = false;
  }
}

async function retryLastOpen() {
  if (!state.lastOpenRequest) return;
  await state.lastOpenRequest();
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

async function addContactByEmail(email) {
  await api('/api/contacts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
  });
  await refreshAll();
}

async function createDirectByEmail(email) {
  try {
    await addContactByEmail(email);
    const found = state.contacts.find((c) => c.email === email);
    if (!found) throw new Error('contact_not_found_after_add');
    await openDirectByContact(found);
  } catch (e) {
    notify(e.error || 'Ошибка создания чата');
  }
}

async function refreshAll() {
  const [chats, contacts] = await Promise.all([
    api('/api/chats'),
    api('/api/contacts')
  ]);
  state.chats = chats.items;
  state.contacts = contacts.items;

  if (state.currentChatId && !state.chats.find((c) => c.id === state.currentChatId)) {
    state.currentChatId = null;
  }
  renderContacts();
  renderChats();
}

function connectSocket() {
  if (state.socket) state.socket.close();
  state.socket = io({ transports: ['websocket', 'polling'] });
  state.socket.on('new_message', (msg) => {
    refreshAll().catch(() => {});
    if (msg.chat_id !== state.currentChatId) return;
    const isStateScreen = $('messages').querySelector('.messages-state');
    if (isStateScreen) $('messages').innerHTML = '';
    $('messages').classList.remove('is-loading', 'is-error', 'is-empty');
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
    if (state.chats[0]) {
      await openChat(state.chats[0].id, state.chats[0].peer_email || '', { contactId: state.chats[0].peer_id || null });
    } else {
      setMessagesStatus('empty', 'Выберите контакт или создайте новый чат.');
    }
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
  const email = $('contactEmail').value.trim().toLowerCase();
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
