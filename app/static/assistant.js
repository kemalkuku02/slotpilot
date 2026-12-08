"use strict";

const form = document.querySelector("#slot-search");
const { service, specialist, period } = form.elements;
const submit = form.querySelector('button[type="submit"]');
const feedback = document.querySelector("#slot-status");
const results = document.querySelector("#slot-results");
const dayLabel = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
let team;
let requestId = 0;

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error("Запрос завершился ошибкой.");
  return response.json();
}

function updateSpecialists() {
  const selected = team.services.find(item => item.id === service.value);
  const eligible = team.specialists.filter(item => selected?.specialist_ids.includes(item.id));
  specialist.replaceChildren(new Option("Любой специалист", ""),
    ...eligible.map(item => new Option(item.name, item.id)));
  specialist.disabled = !eligible.length;
  submit.disabled = !selected;
}

const shortlist = document.querySelector("#shortlist");
const offer = document.querySelector("#offer-text");
const useOffer = document.querySelector("#use-offer");
const chatId = Number(new URLSearchParams(location.search).get("chat"));
useOffer.hidden = !(Number.isSafeInteger(chatId) && chatId > 0);

function updateOffer() {
  const choices = [...results.querySelectorAll("input:checked")];
  shortlist.hidden = !choices.length;
  const lines = choices.map(choice => "• " + choice.value);
  offer.value = ["Есть свободное время на услугу «" + service.selectedOptions[0].textContent + "»:",
    ...lines, "Время указано для " + team.timezone + ". Какой вариант вам удобен?"].join("\n");
}
results.addEventListener("change", updateOffer);
document.querySelector("#clear-offer").addEventListener("click", () => {
  for (const choice of results.querySelectorAll("input:checked")) choice.checked = false;
  updateOffer();
  results.querySelector("input")?.focus();
});
document.querySelector("#copy-offer").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(offer.value);
    feedback.textContent = "Предложение скопировано.";
  } catch {
    offer.focus();
    offer.select();
    feedback.textContent = "Текст выделен. Скопируйте его вручную.";
  }
});
useOffer.addEventListener("click", () => {
  try {
    const key = "slotpilot.admin.drafts";
    const drafts = new Map(JSON.parse(sessionStorage.getItem(key) || "[]"));
    const text = [drafts.get(chatId), offer.value].filter(Boolean).join("\n\n");
    if (text.length > 4000) {
      feedback.textContent = "Черновик длиннее 4000 символов. Уберите несколько вариантов.";
      return;
    }
    drafts.set(chatId, text);
    sessionStorage.setItem(key, JSON.stringify([...drafts]));
    location.assign("/admin?chat=" + chatId);
  } catch { feedback.textContent = "Не удалось сохранить черновик. Скопируйте предложение."; }
});

function render(slots) {
  const days = new Map();
  for (const slot of slots) {
    const date = slot.local_start.slice(0, 10);
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(slot);
  }
  const endTime = new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: team.timezone,
  });
  for (const [date, times] of days) {
    const card = document.createElement("article");
    card.className = "panel slot-day";
    const header = document.createElement("header");
    const title = document.createElement("h2");
    title.textContent = dayLabel.format(new Date(date + "T00:00:00Z"));
    const link = document.createElement("a");
    link.href = "/admin/calendar?date=" + date;
    link.textContent = "Открыть день";
    header.append(title, link);
    const list = document.createElement("ul");
    const additional = document.createElement("ul");
    for (const [index, slot] of times.entries()) {
      const row = document.createElement("li");
      const time = document.createElement("strong");
      time.textContent = slot.local_start.slice(11, 16) + "–" + endTime.format(new Date(slot.end_at));
      const name = document.createElement("span");
      name.textContent = slot.specialist_name;
      const choice = document.createElement("input");
      choice.type = "checkbox";
      choice.value = title.textContent + ", " + time.textContent + " · " + slot.specialist_name;
      choice.setAttribute("aria-label", "В предложение: " + choice.value);
      row.append(choice, time, name);
      (index < 4 ? list : additional).append(row);
    }
    card.append(header, list);
    if (additional.childElementCount) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Другие варианты · " + additional.childElementCount;
      details.append(summary, additional);
      card.append(details);
    }
    results.append(card);
  }
  feedback.textContent = days.size ? "Ближайшие варианты по дням · " + team.timezone :
    "Свободного времени в выбранном периоде нет. Попробуйте увеличить период или выбрать другого специалиста.";
}

form.addEventListener("change", event => {
  if (!team) return;
  if (event.target === service) updateSpecialists();
  requestId++;
  shortlist.hidden = true;
  results.replaceChildren();
  feedback.textContent = "";
  submit.disabled = !service.value;
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  const id = ++requestId;
  const start = new Intl.DateTimeFormat("sv-SE", { timeZone: team.timezone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
  const end = new Date(start + "T00:00:00Z");
  end.setUTCDate(end.getUTCDate() + Number(period.value) - 1);
  submit.disabled = true;
  shortlist.hidden = true;
  results.replaceChildren();
  feedback.textContent = "Ищем свободное время…";
  try {
    const slots = await request("/api/slots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: service.value,
        specialist_id: specialist.value || null,
        start_date: start,
        end_date: end.toISOString().slice(0, 10),
        limit: 1000,
      }),
    });
    if (id === requestId) render(slots);
  } catch {
    if (id === requestId) feedback.textContent = "Не удалось получить расписание. Попробуйте ещё раз.";
  } finally {
    if (id === requestId) submit.disabled = false;
  }
});

request("/admin/api/team").then(data => {
  team = data;
  service.replaceChildren(new Option("Выберите услугу", ""),
    ...team.services.map(item => new Option(item.name, item.id)));
  service.disabled = !team.services.length;
  if (!team.services.length) feedback.textContent = "В этом профиле пока нет услуг.";
}).catch(() => {
  feedback.textContent = "Не удалось загрузить услуги. Обновите страницу.";
});
