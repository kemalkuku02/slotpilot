const chat = document.querySelector("#patient-chat");
const feed = chat.querySelector(".chat-feed");
const form = chat.querySelector("form");
const field = form.querySelector("textarea");
const send = form.querySelector("button");
const statusLine = chat.querySelector(".chat-status");
const preview = location.hostname === "slotpilot-clinic-kema.hardyraspberry16.chatgpt.site";
const endpoint = (preview ? "http://127.0.0.1:8010" : "") + "/clinic-chat/messages";
let key, cursor = 0, polling = false, sending = false, timer;
function sessionKey() {
  let value = localStorage.getItem("slotpilot.clinic.patient");
  if (!value || !/^[a-f0-9]{64}$/.test(value)) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    localStorage.setItem("slotpilot.clinic.patient", value);
  }
  return value;
}
const headers = () => ({Authorization: "Bearer " + key});
const offline = preview ? "Для закрытого предпросмотра откройте сайт на компьютере с запущенным SlotPilot и разрешите браузеру подключение к локальному серверу." : "Связь с клиникой прервалась. Проверяем подключение…";
function appendMessage(item) {
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble " + (item.role === "client" ? "mine" : "theirs");
  const label = document.createElement("small");
  label.textContent = item.role === "client" ? "Вы" : "Регистратура";
  const body = document.createElement("p");
  body.textContent = item.text;
  bubble.append(label, body);
  feed.append(bubble);
  cursor = item.id;
}
async function refreshChat() {
  if (polling || !chat.open || !key) return;
  polling = true;
  try {
    let more;
    do {
      const result = await fetch(endpoint + "?after=" + cursor, {headers: headers(), cache:"no-store", signal:AbortSignal.timeout(10000)});
      if (!result.ok) throw Error();
      const items = await result.json();
      const follow = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 70;
      for (const item of items) appendMessage(item);
      if (follow && items.length) feed.scrollTop = feed.scrollHeight;
      more = items.length === 100;
    } while (chat.open && more);
    if (statusLine.textContent === offline) statusLine.textContent = "";
  } catch { if (!sending) statusLine.textContent = offline; }
  finally { polling = false; }
}
document.addEventListener("click", event => {
    const opener = event.target.closest("[data-open-chat]");
    if (!opener) return;
    if (opener.dataset.draft && !field.value.trim()) field.value = opener.dataset.draft;
    chat.showModal();
    try { key = sessionKey(); }
    catch { statusLine.textContent = "Разрешите хранение данных сайта для приватной переписки."; send.disabled = true; return; }
    refreshChat();
    timer = setInterval(refreshChat, 3000);
    field.focus();
});
chat.querySelector("[data-close-chat]").addEventListener("click", () => chat.close());
chat.addEventListener("close", () => clearInterval(timer));
form.addEventListener("submit", async event => {
  event.preventDefault();
  const text = field.value.trim();
  if (!text || sending || !key) return;
  sending = true;
  send.disabled = true;
  field.readOnly = true;
  statusLine.textContent = "Ожидаем ответ…";
  try {
    const result = await fetch(endpoint, {method:"POST", headers:{...headers(),"Content-Type":"application/json"}, body:JSON.stringify({text})});
    if (!result.ok) {
      if (result.status === 429 || result.status === 409) throw new Error((await result.json()).detail);
      throw new Error("Проверьте историю перед повторной отправкой.");
    }
    field.value = "";
    statusLine.textContent = "";
  } catch (error) {
    statusLine.textContent = error instanceof TypeError ? offline : error.message;
  } finally {
    sending = false;
    send.disabled = false;
    field.readOnly = false;
    await refreshChat();
    if (chat.open) field.focus();
  }
});
