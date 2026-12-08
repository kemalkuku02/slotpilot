"use strict";

const $ = selector => document.querySelector(selector);
const list = $("#conversation-list");
const detail = $("#detail");
const profile = $("#profile");
const layout = $(".inbox-layout");
const filter = $("#status-filter");
const search = $("#chat-search");
const metrics = [...document.querySelectorAll(".metric")];
function readPairs(storage, key) {
  try { return new Map(JSON.parse(storage.getItem(key) || "[]")); }
  catch { return new Map(); }
}
function persist(storage, key, map) {
  try { storage.setItem(key, JSON.stringify([...map])); } catch {}
}
const draftKey = "slotpilot.admin.drafts";
const savedKey = "slotpilot.admin.saved";
const drafts = readPairs(sessionStorage, draftKey);
const saved = readPairs(localStorage, savedKey);
const initialChat = Number(new URLSearchParams(location.search).get("chat"));
const busy = new Set();

const labels = {
  BOT: "Бот",
  HUMAN: "Администратор",
  URGENT_HUMAN: "Срочно",
  CLOSED: "Закрыт",
};
const statusClasses = { BOT: "bot", HUMAN: "human", URGENT_HUMAN: "urgent", CLOSED: "closed" };
const roles = { client: "Клиент", bot: "Бот", admin: "Администратор" };
const bookingLabels = { confirmed: "Подтверждена", cancelled: "Отменена" };
const dayFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
let conversations = [];
let current = null;
let snapshot = null;
let listRequest = 0;
let threadRequest = 0;
let noticeTimer;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function formatDate(value, formatter = dateFormat) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.valueOf()) ? formatter.format(date) : "—";
}

function clientName(row) {
  return row.client_name || "Клиент " + row.client_id;
}

function avatar(row) {
  const initials = row.client_name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase();
  return '<span class="avatar" aria-hidden="true" data-tone="' + Number(row.client_id) % 4 + '">' + esc(initials || "#") + "</span>";
}

function statusBadge(status) {
  return '<span class="status ' + (statusClasses[status] || "") + '">' + esc(labels[status] || status) + "</span>";
}

function channelLabel(channel) {
  return ({ telegram: "Telegram", web: "Веб" })[channel] || channel || "—";
}

function notice(message, error = false) {
  const element = $("#notice");
  element.textContent = message;
  element.classList.toggle("error", error);
  element.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element.hidden = true; }, 4400);
}

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Ошибка " + response.status);
  return data;
}

function renderList({ reset = false } = {}) {
  const top = reset ? 0 : list.scrollTop;
  const query = search.value.toLocaleLowerCase("ru").trim();
  const status = filter.value;
  const totals = {};
  for (const row of conversations) {
    totals[row.status] = (totals[row.status] ?? 0) + 1;
    if (row.urgent && row.status !== "URGENT_HUMAN") totals.URGENT_HUMAN = (totals.URGENT_HUMAN ?? 0) + 1;
  }

  for (const button of metrics) {
    const key = button.dataset.filter;
    const count = key === "all" ? conversations.length : totals[key] ?? 0;
    button.querySelector("strong").textContent = count;
    button.setAttribute("aria-pressed", String(key === status));
    button.dataset.alert = String(count > 0);
  }

  const rows = conversations.filter(row => (
    (status === "all" || (status === "saved" ? saved.has(row.id) : status === "URGENT_HUMAN" ? row.urgent : row.status === status)) &&
    (!query || [clientName(row), channelLabel(row.channel), row.id, "#" + row.id, row.last_message]
      .some(value => String(value ?? "").toLocaleLowerCase("ru").includes(query)))
  ));
  $("#conversation-count").textContent = rows.length;
  const focusedId = document.activeElement?.closest("#conversation-list [data-id]")?.dataset.id;
  const html = rows.map(row => {
    const id = Number(row.id);
    const selected = id === current;
    const urgent = row.urgent;
    return `
      <button type="button" class="conversation ${selected ? "active" : ""} ${urgent ? "urgent-row" : ""}"
        data-id="${id}" ${selected ? 'aria-current="true"' : ""}>
        ${avatar(row)}
        <span>
          <span class="conversation-line"><span class="conversation-name">${saved.has(id) ? "★ " : ""}${esc(clientName(row))}</span>
            <time class="conversation-time">${formatDate(row.updated_at, timeFormat)}</time></span>
          <span class="conversation-preview">${esc(row.last_message || "Пока нет сообщений")}</span>
          <span class="conversation-line">${statusBadge(urgent ? "URGENT_HUMAN" : row.status)}<span class="conversation-time">${esc(channelLabel(row.channel))}</span></span>
        </span>
      </button>`;
  }).join("");
  const content = html || '<p class="list-empty">Подходящих диалогов пока нет.</p>';
  if (list.dataset.content !== content) {
    list.innerHTML = content;
    list.dataset.content = content;
    if (focusedId) list.querySelector('[data-id="' + Number(focusedId) + '"]')?.focus({ preventScroll: true });
  }
  list.scrollTop = top;
}

async function loadList() {
  const sequence = ++listRequest;
  try {
    const rows = await request("/admin/api/conversations");
    if (sequence !== listRequest) return;
    conversations = rows;
    renderList();
    if (current === null && rows.some(row => row.id === initialChat)) {
      openChat(initialChat);
    } else if (current === null && rows.length && matchMedia("(min-width: 731px)").matches) {
      openChat(Number(rows[0].id), false);
    }
  } catch (error) {
    if (sequence === listRequest) notice(error.message, true);
  }
}

function renderHeader(chat) {
  const buttons = {
    BOT: '<button type="button" class="btn primary" data-action="claim">Перехватить</button>',
    HUMAN: '<button type="button" class="btn" data-action="return">Вернуть боту</button>',
    URGENT_HUMAN: '<button type="button" class="btn" data-action="return">Вернуть боту</button>',
  };
  $("#thread-head").innerHTML = `
    <div class="thread-person">
      <button type="button" class="btn mobile-back" data-back aria-label="Назад к диалогам">←</button>
      ${avatar(chat)}
      <div><h2>${esc(clientName(chat))}</h2>${statusBadge(chat.status)} ${chat.urgent ? statusBadge("URGENT_HUMAN") : ""}</div>
    </div>
    <div class="head-actions">${buttons[chat.status] || ""}
      ${chat.status !== "CLOSED" ? '<button type="button" class="btn danger" data-action="close">Закрыть</button>' : ""}
    </div>`;
}

function renderProfile(chat) {
  const bookings = (chat.bookings || []).map(booking => `
    <article class="booking"><strong>${esc(booking.service_name)}</strong>
      <small>${formatDate(booking.start_at)}${booking.price ? " · " + esc(booking.price) + " ₽" : ""}</small>
      <small>${esc(bookingLabels[booking.status] || booking.status)}</small>
    </article>`).join("");
  profile.innerHTML = `
    <section class="profile-section"><dl>
      <div><dt>Диалог</dt><dd>#${Number(chat.id)} · ${esc(channelLabel(chat.channel))}</dd></div>
      <div><dt>Телефон</dt><dd>${esc(chat.phone || "Не указан")}</dd></div>
      <div><dt>Сообщения</dt><dd>${chat.messages.length}</dd></div>
    </dl><div class="profile-tools">
      <button class="btn" type="button" data-save-chat aria-pressed="${saved.has(chat.id)}">${saved.has(chat.id) ? "★ Отмечен" : "☆ Отметить диалог"}</button>
      <a class="btn" href="/admin/assistant?chat=${Number(chat.id)}">Подобрать время</a>
    </div></section>
    <section class="profile-section"><h3>Записи клиента</h3>${bookings || '<p class="muted">Записей пока нет.</p>'}</section>`;
}

function appendMessages(container, messages, previousDay = "") {
  const items = messages.map(message => {
    const day = formatDate(message.created_at, dayFormat);
    const divider = day !== previousDay ? '<div class="message-day">' + day + "</div>" : "";
    previousDay = day;
    const role = Object.hasOwn(roles, message.role) ? message.role : "client";
    return divider + `<article class="message ${role}">
      <div class="message-meta"><span>${roles[role]}</span><time>${formatDate(message.created_at, timeFormat)}</time></div>
      <div class="message-text">${esc(message.text)}</div>
    </article>`;
  });
  container.insertAdjacentHTML("beforeend", items.join(""));
}

function updateJump() {
  const messages = $("#messages");
  if (!messages) return;
  const button = $("#jump");
  button.disabled = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 2;
}

function jumpToLatest() {
  const messages = $("#messages");
  if (!messages) return;
  messages.scrollTop = messages.scrollHeight;
  updateJump();
}

function renderComposer(chat) {
  const composer = $("#composer");
  if (chat.status === "BOT") {
    composer.innerHTML = '<p class="muted">Чтобы ответить клиенту, перехватите диалог.</p>';
    return;
  }
  if (chat.status === "CLOSED") {
    composer.innerHTML = '<p class="muted">Диалог закрыт.</p>';
    return;
  }
  composer.innerHTML = `<form id="reply-form">
    <div class="quick-replies" aria-label="Заготовки ответа">
      <button type="button" class="btn" data-snippet="Здравствуйте! Чем могу помочь?">Приветствие</button>
      <button type="button" class="btn" data-snippet="В какой день вам удобно прийти? Есть предпочтения по времени?">Уточнить время</button>
      <button type="button" class="btn" data-snippet="Подскажите, пожалуйста, как к вам обращаться?">Уточнить имя</button>
    </div><div class="compose-row">
      <textarea id="reply" rows="2" maxlength="4000" aria-label="Ответ клиенту" placeholder="Напишите ответ…" required></textarea>
      <button class="btn primary" type="submit">Отправить</button>
    </div>
    <div class="send-hint"><span>Ctrl + Enter</span><span id="reply-count"></span></div>
  </form>`;
  const input = $("#reply");
  input.value = drafts.get(chat.id) || "";
  const syncDraft = () => {
    if (input.value) drafts.set(chat.id, input.value);
    else drafts.delete(chat.id);
    persist(sessionStorage, draftKey, drafts);
    $("#reply-count").textContent = input.value.length + " / 4000";
  };
  composer.querySelector(".quick-replies").addEventListener("click", event => {
    const snippet = event.target.closest("[data-snippet]")?.dataset.snippet;
    if (!snippet) return;
    const value = input.value && input.selectionStart > 0 ? " " + snippet : snippet;
    if (input.value.length - (input.selectionEnd - input.selectionStart) + value.length > input.maxLength) {
      notice("Ответ уже занимает почти 4000 символов.", true);
      return;
    }
    input.setRangeText(value, input.selectionStart, input.selectionEnd, "end");
    input.focus();
    syncDraft();
  });
  input.addEventListener("input", syncDraft);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      input.form.requestSubmit();
    }
  });
  input.form.addEventListener("submit", sendReply);
  syncDraft();
}

function renderChat(chat) {
  const before = snapshot;
  const fresh = before?.id !== chat.id;
  if (fresh) {
    detail.innerHTML = `<header class="panel-head thread-head" id="thread-head"></header>
      <div class="messages" id="messages" aria-label="История сообщений" tabindex="0"></div>
      <div class="jump-bar"><button type="button" class="btn" id="jump">↓ К последним сообщениям</button></div>
      <div class="composer" id="composer"></div>`;
    $("#messages").addEventListener("scroll", updateJump);
    $("#jump").addEventListener("click", jumpToLatest);
  }
  const headerChanged = fresh || before.status !== chat.status || before.urgent !== chat.urgent || before.client_name !== chat.client_name;
  if (headerChanged) renderHeader(chat);
  if (fresh || before.status !== chat.status) renderComposer(chat);
  if (fresh || before.phone !== chat.phone || before.messages.length !== chat.messages.length ||
      JSON.stringify(before.bookings) !== JSON.stringify(chat.bookings)) renderProfile(chat);

  const messages = $("#messages");
  const top = messages.scrollTop;
  const previous = fresh ? [] : before.messages;
  const append = previous.length <= chat.messages.length &&
    previous.every((message, i) => message.id === chat.messages[i].id && message.text === chat.messages[i].text);
  if (!append || previous.length !== chat.messages.length || fresh) {
    if (!append || !previous.length) messages.replaceChildren();
    if (chat.messages.length) {
      const start = append ? previous.length : 0;
      const previousDay = start ? formatDate(previous.at(-1).created_at, dayFormat) : "";
      appendMessages(messages, chat.messages.slice(start), previousDay);
    } else {
      messages.innerHTML = '<p class="list-empty">Сообщений пока нет.</p>';
    }
    messages.scrollTop = fresh ? messages.scrollHeight : top;
  }
  snapshot = chat;
  updateJump();
}

async function refreshChat(id = current) {
  if (id === null || id !== current) return;
  const sequence = ++threadRequest;
  try {
    const chat = await request("/admin/api/conversations/" + id);
    if (current === id && sequence === threadRequest) renderChat(chat);
  } catch (error) {
    if (current === id && sequence === threadRequest) notice(error.message, true);
  }
}

function openChat(id, reveal = true) {
  current = id;
  if (reveal) layout.classList.add("has-thread");
  if (snapshot?.id !== id) {
    detail.innerHTML = '<p class="list-empty">Загружаем переписку…</p>';
    profile.innerHTML = '<p class="list-empty">Загружаем данные клиента…</p>';
    snapshot = null;
  }
  renderList();
  return refreshChat(id);
}

async function changeStatus(action, button) {
  const id = current;
  if (id === null || busy.has(id)) return;
  busy.add(id);
  button.disabled = true;
  try {
    await request("/admin/api/conversations/" + id + "/" + action, { method: "POST" });
    await Promise.all([loadList(), refreshChat(id)]);
    notice({ claim: "Диалог у администратора.", return: "Диалог возвращён боту.", close: "Диалог закрыт." }[action]);
  } catch (error) {
    notice(error.message, true);
  } finally {
    busy.delete(id);
    button.disabled = false;
  }
}

async function sendReply(event) {
  event.preventDefault();
  const id = current;
  const input = $("#reply");
  const text = input.value.trim();
  if (!text || id === null || busy.has(id)) return;
  const button = input.form.querySelector('button[type="submit"]');
  const sentDraft = input.value;
  busy.add(id);
  button.disabled = true;
  try {
    await request("/admin/api/conversations/" + id + "/reply", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
    });
    if (drafts.get(id) === sentDraft) {
      drafts.delete(id);
      persist(sessionStorage, draftKey, drafts);
      const activeInput = $("#reply");
      if (current === id && activeInput?.value === sentDraft) {
        activeInput.value = "";
        activeInput.dispatchEvent(new Event("input"));
      }
    }
    await Promise.all([loadList(), refreshChat(id)]);
    if (current === id) jumpToLatest();
  } catch (error) {
    notice(error.message, true);
  } finally {
    busy.delete(id);
    button.disabled = false;
  }
}

list.addEventListener("click", event => {
  const button = event.target.closest("[data-id]");
  if (button) openChat(Number(button.dataset.id));
});
detail.addEventListener("click", event => {
  const action = event.target.closest("[data-action]");
  if (action) changeStatus(action.dataset.action, action);
  if (event.target.closest("[data-back]")) layout.classList.remove("has-thread");
});
profile.addEventListener("click", event => {
  if (!event.target.closest("[data-save-chat]") || !snapshot) return;
  if (saved.has(current)) saved.delete(current);
  else saved.set(current, true);
  persist(localStorage, savedKey, saved);
  renderProfile(snapshot);
  renderList();
  profile.querySelector("[data-save-chat]").focus({ preventScroll: true });
});
document.addEventListener("keydown", event => {
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !event.target.closest("input,textarea,select,[contenteditable=true]")) {
    event.preventDefault();
    layout.classList.remove("has-thread");
    search.focus();
  }
});
search.addEventListener("input", () => renderList({ reset: true }));
filter.addEventListener("change", () => renderList({ reset: true }));
for (const button of metrics) {
  button.addEventListener("click", () => {
    filter.value = button.dataset.filter;
    layout.classList.remove("has-thread");
    renderList({ reset: true });
  });
}

function setConnection(online) {
  $("#connection-dot").classList.toggle("online", online);
  $("#connection-label").textContent = online ? "Обновления подключены" : "Переподключение…";
}

loadList();
const stream = new EventSource("/admin/events");
stream.onopen = () => setConnection(true);
stream.onerror = () => setConnection(false);
stream.onmessage = () => Promise.all([loadList(), refreshChat()]);
