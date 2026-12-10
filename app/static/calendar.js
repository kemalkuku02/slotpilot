"use strict";

const $ = selector => document.querySelector(selector);
const form = $("#manual-form");
const dialog = $("#manual-dialog");
const formStatus = $("#manual-status");
const submit = form.querySelector('button[type="submit"]');
const view = $("#calendar-view");
const hiddenDoctors = new Set();
const eventByKey = new Map();
const groupDialog = $("#group-dialog");
const monthFormat = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
let month, positioned;
const displayDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" });
const weekday = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const weekNames = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const fields = Object.fromEntries([...form.querySelectorAll("[name]")].map(input => [input.name, input]));
let state, selected, monday, localDate, localTime;
let weekRequest = 0;
let slotRequest = 0;
let formDate;
let saving = false;
let noticeTimer;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function dateOf(isoDay) {
  return new Date(isoDay + "T00:00:00Z");
}

function shiftDay(day, offset) {
  const date = dateOf(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function weekdayIndex(day) {
  return (dateOf(day).getUTCDay() + 6) % 7;
}

function notify(text, error = false) {
  const box = $("#notice");
  box.textContent = text;
  box.classList.toggle("error", error);
  box.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { box.hidden = true; }, 4400);
}

async function request(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.detail === "string" ? body.detail : "Ошибка " + response.status);
  return body;
}

function selectOptions(element, options) {
  const old = element.value;
  element.replaceChildren(...options.map(([value, name]) => new Option(name, value)));
  if (options.some(([value]) => value === old)) element.value = old;
}

function doctorName(id) {
  if (!id) return "Все специалисты";
  return state.specialists.find(doctor => doctor.id === id)?.name || id;
}

function timePosition(value, day) {
  const instant = new Date(value);
  const localDay = localDate.format(instant);
  if (localDay < day) return 0;
  if (localDay > day) return 1440;
  const [hours, minutes] = localTime.format(instant).split(":").map(Number);
  return hours * 60 + minutes;
}

function minuteLabel(value) {
  return String(Math.floor(value / 60)).padStart(2, "0") + ":" + String(value % 60).padStart(2, "0");
}

function tone(id) {
  if (!id) return "google";
  const index = state.specialists.findIndex(doctor => doctor.id === id);
  if (index >= 0) return String(index % 8);
  const hash = Array.from(id).reduce((sum, char) => (sum * 31 + char.codePointAt(0)) >>> 0, 0);
  return String(hash % 8);
}

function showRow(row) {
  return row.specialist_id ? !hiddenDoctors.has(row.specialist_id) : $("#google-layer").checked;
}

function renderMonth() {
  $("#month-label").textContent = monthFormat.format(dateOf(month));
  const first = shiftDay(month, -weekdayIndex(month));
  const days = weekNames.map(name => '<span class="mini-weekday">' + name + '</span>');
  for (let offset = 0; offset < 42; offset++) {
    const day = shiftDay(first, offset);
    const classes = ["mini-day"];
    if (day.slice(0, 7) !== month.slice(0, 7)) classes.push("outside");
    if (day === state.today) classes.push("is-today");
    days.push(`<button type="button" class="${classes.join(" ")}" data-day="${day}"
      aria-label="${esc(weekday.format(dateOf(day)))}" aria-pressed="${day === selected}">${dateOf(day).getUTCDate()}</button>`);
  }
  replaceContent($("#month-days"), days.join(""));
}

function replaceContent(element, html, focusAttribute = "data-day") {
  if (element.innerHTML === html || element.renderedHTML === html) return;
  const active = document.activeElement;
  const key = element.contains(active) && active.getAttribute(focusAttribute);
  element.innerHTML = html;
  element.renderedHTML = html;
  if (key) {
    [...element.querySelectorAll("[" + focusAttribute + "]")]
      .find(node => node.getAttribute(focusAttribute) === key)?.focus({ preventScroll: true });
  }
}

function renderLayers() {
  const ids = new Set(state.specialists.map(row => row.id));
  const doctors = [...state.specialists];
  for (const row of state.bookings) {
    if (!ids.has(row.specialist_id)) {
      ids.add(row.specialist_id);
      doctors.push({ id: row.specialist_id, name: row.specialist_id });
    }
  }
  const html = doctors.map(doctor => `<label class="layer" data-tone="${tone(doctor.id)}">
    <input type="checkbox" data-doctor="${esc(doctor.id)}" ${hiddenDoctors.has(doctor.id) ? "" : "checked"}>
    ${esc(doctor.name)}</label>`).join("");
  replaceContent($("#doctor-layers"), html || '<p class="muted">Специалисты ещё не добавлены.</p>', "data-doctor");
  $("#show-doctors").disabled = !hiddenDoctors.size;
  const shifts = state.specialists.filter(doctor => !hiddenDoctors.has(doctor.id)).map(doctor => {
    const intervals = doctor.schedule[weekdayIndex(selected)] || [];
    const hours = intervals.map(interval => interval.start.slice(0, 5) + "–" + interval.end.slice(0, 5)).join(", ");
    return '<div>' + esc(doctor.name) + '<small>' + esc(hours || "Выходной") + '</small></div>';
  }).join("");
  replaceContent($("#shift-list"), shifts || '<p class="muted">Нет выбранных специалистов.</p>');
}

function calendarDays() {
  return view.value === "day" ? [selected] : weekNames.map((_, offset) => shiftDay(monday, offset));
}

function visibleEventsForDay(day) {
  const local = state.bookings.filter(row => row.status !== "cancelled");
  const rows = [...($("#cancelled-layer").checked ? state.bookings : local), ...state.google_busy];
  return rows.filter(row => {
    const end = new Date(new Date(row.end_at).valueOf() - 1);
    return showRow(row) && localDate.format(new Date(row.start_at)) <= day && localDate.format(end) >= day;
  }).map(row => {
    const start = timePosition(row.start_at, day);
    const end = timePosition(row.end_at, day);
    const imported = Object.hasOwn(row, "title");
    const conflict = imported && local.some(booking => (
      (!row.specialist_id || row.specialist_id === booking.specialist_id) &&
      new Date(booking.start_at) < new Date(row.end_at) && new Date(booking.end_at) > new Date(row.start_at)
    ));
    const key = (imported ? "g:" : "b:") + row.id + ":" + day;
    const event = { row, start, end: Math.max(start + 1, end), imported, conflict, day, key };
    eventByKey.set(key, event);
    return event;
  }).sort((a, b) => a.start - b.start || b.end - a.end);
}

const plural = new Intl.PluralRules("ru");
function eventCount(count) {
  const word = { one: "событие", few: "события", many: "событий" }[plural.select(count)] || "событий";
  return count + " " + word;
}

function eventInfo(event) {
  const { row, imported, start, end } = event;
  const title = imported ? row.title : row.client;
  const service = imported ? "Google Calendar" : state.services.find(item => item.id === row.service_id)?.name || row.service_id;
  const hours = start === 0 && end === 1440 ? "Весь день" : minuteLabel(start) + "–" + minuteLabel(end);
  const flag = event.conflict ? "Пересечение" : row.status === "cancelled" ? "Отменена" : "";
  return { title, service, hours, flag };
}

function eventCard(event, position = "") {
  const { title, service, hours, flag } = eventInfo(event);
  const { row, start, end } = event;
  const compact = end - start < 45;
  const label = [hours, title, service, doctorName(row.specialist_id), flag].filter(Boolean).join(" · ");
  return `<button type="button" class="event-card ${compact ? "short" : ""} ${event.conflict ? "conflict" : ""} ${row.status === "cancelled" ? "cancelled" : ""}"
    data-event="${esc(event.key)}" data-tone="${tone(row.specialist_id)}" ${position} aria-label="${esc(label)}" title="${esc(label)}">
    <span class="card-time">${compact ? minuteLabel(start) : hours}</span><strong>${esc(title)}</strong>
  </button>`;
}

function dayAgenda(events) {
  if (!events.length) return '<p class="calendar-empty">На этот день нет событий с выбранными фильтрами.</p>';
  const entries = events.map(event => {
    const { row } = event;
    const { hours, title, service, flag } = eventInfo(event);
    return `<button type="button" class="agenda-row ${row.status === "cancelled" ? "cancelled" : ""}" data-event="${esc(event.key)}" data-tone="${tone(row.specialist_id)}">
      <span class="agenda-time">${hours}</span>
      <span class="agenda-visit"><strong>${esc(title)}</strong><small>${esc(service)}</small></span>
      <span class="agenda-doctor">${esc(doctorName(row.specialist_id))}${flag ? '<small class="agenda-flag">' + esc(flag) + '</small>' : ''}</span>
      <span class="agenda-open" aria-hidden="true">›</span></button>`;
  }).join("");
  return '<div class="agenda-labels" aria-hidden="true"><span>Время</span><span>Клиент и услуга</span><span>Специалист</span></div>' + entries;
}

function groupAttributes(events) {
  const keys = events.map(event => event.key);
  return `aria-haspopup="dialog" aria-controls="group-dialog" data-group="${esc(JSON.stringify(keys))}"`;
}

function timedCards(events, firstMinute, lastMinute) {
  const groups = [];
  for (const event of events) {
    const last = groups.at(-1);
    // Reserve enough height for a readable button, including very short imported events.
    const bottom = Math.max(event.end, event.start + 26);
    if (last && event.start < last.bottom) {
      last.events.push(event);
      last.bottom = Math.max(last.bottom, bottom);
      last.end = Math.max(last.end, event.end);
    } else {
      groups.push({ events: [event], bottom, end: event.end });
    }
  }
  return groups.map(({ events: items, end, bottom }) => {
    const first = items[0];
    const scale = 100 / (lastMinute - firstMinute);
    const position = `style="--top:${(first.start - firstMinute) * scale}%;--height:${(Math.min(bottom, lastMinute) - first.start) * scale}%"`;
    if (items.length === 1) return eventCard(first, position);
    const hours = minuteLabel(first.start) + "–" + minuteLabel(end);
    const label = eventCount(items.length);
    const dots = [...new Set(items.map(item => tone(item.row.specialist_id)))].map(value =>
      `<i data-tone="${value}"></i>`).join("");
    return `<button type="button" class="event-card event-group ${end - first.start < 45 ? "short" : ""} ${items.some(item => item.conflict) ? "conflict" : ""}" ${position}
      ${groupAttributes(items)} aria-label="${hours}, ${label}. Посмотреть события" title="${hours} · ${label}">
      <span class="card-time">${end - first.start < 45 ? minuteLabel(first.start) : hours}</span>
      <strong>${label} <span aria-hidden="true">›</span></strong><span class="group-tones" aria-hidden="true">${dots}</span></button>`;
  }).join("");
}

function renderTimeline() {
  const days = calendarDays();
  eventByKey.clear();
  const columns = days.map(day => {
    const events = visibleEventsForDay(day);
    return { day, events, allDay: events.filter(event => event.start === 0 && event.end === 1440),
      timed: events.filter(event => event.start !== 0 || event.end !== 1440) };
  });
  const first = dateOf(days[0]);
  const last = dateOf(days.at(-1));
  $("#period-label").textContent = days.length === 1 ? weekday.format(first) :
    displayDate.format(first) + " — " + displayDate.format(last);
  const grid = $("#calendar-grid");
  const scroll = $("#calendar-scroll");
  const periodKey = view.value + ":" + days[0];
  const scrollTop = positioned === periodKey ? scroll.scrollTop : 0;
  positioned = periodKey;
  grid.dataset.view = view.value;
  if (view.value === "day") {
    replaceContent(grid, dayAgenda(columns[0].events), "data-event");
    scroll.scrollTop = scrollTop;
    return;
  }
  const timed = columns.flatMap(column => column.timed);
  const firstHour = timed.reduce((hour, event) => Math.min(hour, Math.floor(event.start / 60)), 8);
  const lastHour = timed.reduce((hour, event) => Math.max(hour, Math.ceil(event.end / 60)), 20);
  grid.style.setProperty("--hours", lastHour - firstHour);
  const dayHeaders = columns.map(({ day, events }) => `<div class="timeline-day ${day === selected ? "selected" : ""} ${day === state.today ? "today" : ""}">
    <button type="button" data-day="${day}" aria-label="Открыть день: ${esc(weekday.format(dateOf(day)))}, ${eventCount(events.length)}">
      <span>${weekNames[weekdayIndex(day)]}</span><strong>${dateOf(day).getUTCDate()}</strong>
      <small>${events.length ? eventCount(events.length) : "—"}</small></button></div>`).join("");
  const allDay = columns.some(column => column.allDay.length) ? `<div class="timeline-row timeline-all-day">
    <span class="timeline-corner">Весь день</span>${columns.map(column => '<div class="all-day-cell">' +
      (column.allDay.length > 1
        ? `<button type="button" class="event-card event-group" ${groupAttributes(column.allDay)}><strong>${eventCount(column.allDay.length)} ›</strong></button>`
        : column.allDay.map(event => eventCard(event)).join("")) + "</div>").join("")}
    </div>` : "";
  const hours = Array.from({ length: lastHour - firstHour }, (_, offset) =>
    '<span class="hour-label">' + minuteLabel((firstHour + offset) * 60) + '</span>').join("");
  const timelines = columns.map(({ day, timed }) => `<div class="timeline-column ${day === selected ? "selected" : ""} ${weekdayIndex(day) >= 5 ? "weekend" : ""}"
    aria-label="${esc(weekday.format(dateOf(day)))}">${timedCards(timed, firstHour * 60, lastHour * 60)}</div>`).join("");
  replaceContent(grid, `<div class="timeline-header"><div class="timeline-row">
      <span class="timeline-corner">Часы</span>${dayHeaders}</div>${allDay}</div>
    <div class="timeline-row"><div class="timeline-hours" aria-hidden="true">${hours}</div>${timelines}</div>`, "data-event");
  scroll.scrollTop = scrollTop;
}

function render() {
  $("#calendar-timezone").textContent = "Часовой пояс · " + state.timezone;
  $("#new-booking").disabled = selected < state.today || !state.services.length;
  const last = state.google.checked_at ? new Date(state.google.checked_at) : null;
  const fresh = last && Date.now() - last.valueOf() < 60_000;
  $("#calendar-dot").classList.toggle("online", !!fresh);
  $("#calendar-sync").textContent = !state.google.connected ? "Google не подключён" :
    fresh ? "Google · " + localTime.format(last) : "Google · ожидаем обновления";
  renderMonth();
  renderLayers();
  renderTimeline();
}

async function loadWeek(day, background = false) {
  const sequence = ++weekRequest;
  try {
    if (!day) {
      const initial = await request("/admin/api/calendar");
      if (sequence !== weekRequest) return;
      day = initial.today;
    }
    const start = shiftDay(day, -weekdayIndex(day));
    const data = await request("/admin/api/calendar?start_date=" + start + "&end_date=" + shiftDay(start, 6));
    if (sequence !== weekRequest) return;
    if (background && document.querySelector("dialog[open]")) return;
    if (background && selected && start === monday) day = selected;
    state = data;
    selected = day;
    monday = start;
    if (!background) month = day.slice(0, 7) + "-01";
    localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: data.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    localTime = new Intl.DateTimeFormat("ru-RU", { timeZone: data.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    render();
  } catch (error) {
    if (sequence === weekRequest && !background) {
      if (!state) $("#calendar-grid").textContent = "Расписание не загрузилось.";
      notify(error.message, true);
    }
  }
}

function openDay(day) {
  if (!day) return;
  const start = shiftDay(day, -weekdayIndex(day));
  if (state && start === monday) {
    weekRequest++;
    selected = day;
    month = day.slice(0, 7) + "-01";
    render();
  } else {
    loadWeek(day);
  }
}

function shiftMonth(offset) {
  if (!month) return;
  const date = dateOf(month);
  date.setUTCMonth(date.getUTCMonth() + offset);
  month = date.toISOString().slice(0, 10);
  renderMonth();
}

function showEvent(key) {
  const event = eventByKey.get(key);
  if (!event) return;
  const { row, start, end, day, imported, conflict } = event;
  $("#event-title").textContent = imported ? row.title : row.client;
  $("#event-date").textContent = weekday.format(dateOf(day)) + " · " + minuteLabel(start) + "–" + minuteLabel(end);
  const details = [["Специалист", doctorName(row.specialist_id)]];
  if (imported) {
    details.push(["Источник", "Google Calendar"]);
    if (conflict) details.push(["Внимание", "Время пересекается с записью в SlotPilot"]);
  } else {
    const service = state.services.find(item => item.id === row.service_id)?.name || row.service_id;
    details.push(["Услуга", service], ["Статус", row.status === "cancelled" ? "Отменена" : row.mirrored ? "Синхронизировано с Google" :
      state.google.connected ? "Ожидает Google" : "Подтверждена"]);
    if (row.phone) details.push(["Телефон", row.phone]);
  }
  $("#event-details").innerHTML = details.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("");
  const cancel = $("#cancel-event");
  cancel.hidden = imported || row.status === "cancelled";
  cancel.dataset.booking = imported ? "" : String(row.id);
  $("#event-dialog").showModal();
}

function setFormStatus(message, error = false) {
  formStatus.textContent = message;
  formStatus.classList.toggle("error", error);
}

async function loadSlots() {
  const sequence = ++slotRequest;
  const service = fields.service_id.value;
  const doctor = fields.specialist_id.value;
  submit.disabled = true;
  selectOptions(fields.start_at, [["", "Выберите время"]]);
  fields.start_at.disabled = true;
  if (!service || !doctor) {
    setFormStatus("");
    return;
  }
  setFormStatus("Ищем свободное время…");
  try {
    const slots = await request("/api/slots", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service_id: service, specialist_id: doctor, start_date: formDate, end_date: formDate, limit: 1000 }),
    });
    if (sequence !== slotRequest || !dialog.open) return;
    const available = slots;
    selectOptions(fields.start_at, [["", "Выберите время"], ...available.map(slot => [
      slot.start_at, localTime.format(new Date(slot.start_at)) + "–" + localTime.format(new Date(slot.end_at)),
    ])]);
    fields.start_at.disabled = !available.length;
    setFormStatus(available.length ? "" : "На этот день у специалиста нет свободного времени.");
  } catch (error) {
    if (sequence === slotRequest) setFormStatus(error.message, true);
  }
}

function setFormDoctors(preferredDoctor) {
  const service = state.services.find(item => item.id === fields.service_id.value);
  const eligible = state.specialists.filter(item => service?.specialist_ids.includes(item.id));
  selectOptions(fields.specialist_id, [["", "Выберите специалиста"], ...eligible.map(item => [item.id, item.name])]);
  if (eligible.some(item => item.id === preferredDoctor)) fields.specialist_id.value = preferredDoctor;
  else if (eligible.length === 1) fields.specialist_id.value = eligible[0].id;
  loadSlots();
}

$("#new-booking").addEventListener("click", () => {
  form.reset();
  formDate = selected;
  $("#manual-day").textContent = weekday.format(dateOf(formDate));
  selectOptions(fields.service_id, [["", "Выберите услугу"], ...state.services.map(item => [item.id, item.name + " · " + item.duration_min + " мин"])]);
  dialog.showModal();
  setFormDoctors();
  fields.name.focus();
});
fields.service_id.addEventListener("change", () => setFormDoctors());
fields.specialist_id.addEventListener("change", loadSlots);
fields.start_at.addEventListener("change", () => { submit.disabled = !fields.start_at.value; });
$("#close-manual").addEventListener("click", () => { if (!saving) dialog.close(); });
$("#dismiss-manual").addEventListener("click", () => { if (!saving) dialog.close(); });
dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving) return;
  const payload = Object.fromEntries(new FormData(form));
  saving = true;
  submit.disabled = true;
  setFormStatus("Сохраняем и проверяем время…");
  try {
    await request("/admin/api/calendar/bookings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    dialog.close();
    notify("Запись добавлена.");
    await loadWeek(formDate);
  } catch (error) {
    setFormStatus(error.message, true);
    submit.disabled = !fields.start_at.value;
  } finally {
    saving = false;
  }
});

$("#cancel-event").addEventListener("click", async event => {
  const button = event.currentTarget;
  const booking = Number(button.dataset.booking);
  if (!booking || !confirm("Отменить запись? Время снова станет доступно.")) return;
  button.disabled = true;
  try {
    await request("/admin/api/calendar/bookings/" + booking + "/cancel", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed: true }),
    });
    $("#event-dialog").close();
    if (groupDialog.open) groupDialog.close();
    notify("Запись отменена.");
    await loadWeek(selected);
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("#close-event").addEventListener("click", () => $("#event-dialog").close());
$("#close-group").addEventListener("click", () => groupDialog.close());
$("#group-events").addEventListener("click", event => {
  const item = event.target.closest("[data-event]");
  if (item) showEvent(item.dataset.event);
});
$("#calendar-grid").addEventListener("click", event => {
  const group = event.target.closest("[data-group]");
  if (group) {
    const events = JSON.parse(group.dataset.group).map(key => eventByKey.get(key));
    const first = events[0];
    const lastMinute = events.reduce((end, item) => Math.max(end, item.end), first.end);
    const hours = first.start === 0 && lastMinute === 1440 ? "Весь день" : minuteLabel(first.start) + "–" + minuteLabel(lastMinute);
    $("#group-title").textContent = eventCount(events.length);
    $("#group-date").textContent = weekday.format(dateOf(first.day)) + " · " + hours;
    $("#group-events").innerHTML = dayAgenda(events);
    groupDialog.showModal();
    return;
  }
  const item = event.target.closest("[data-event]");
  if (item) showEvent(item.dataset.event);
  else {
    const heading = event.target.closest("[data-day]");
    if (heading) {
      view.value = "day";
      openDay(heading.dataset.day);
    }
  }
});
$("#month-days").addEventListener("click", event => openDay(event.target.closest("[data-day]")?.dataset.day));
$("#previous-month").addEventListener("click", () => shiftMonth(-1));
$("#next-month").addEventListener("click", () => shiftMonth(1));
$("#previous-period").addEventListener("click", () => { if (selected) openDay(shiftDay(selected, view.value === "day" ? -1 : -7)); });
$("#next-period").addEventListener("click", () => { if (selected) openDay(shiftDay(selected, view.value === "day" ? 1 : 7)); });
$("#today").addEventListener("click", () => { if (state) openDay(state.today); });
$("#show-doctors").addEventListener("click", () => { if (state) { hiddenDoctors.clear(); render(); } });
$("#doctor-layers").addEventListener("change", event => {
  const doctor = event.target.dataset.doctor;
  if (!doctor) return;
  if (event.target.checked) hiddenDoctors.delete(doctor);
  else hiddenDoctors.add(doctor);
  render();
});
$("#google-layer").addEventListener("change", () => { if (state) renderTimeline(); });
$("#cancelled-layer").addEventListener("change", () => { if (state) renderTimeline(); });
view.addEventListener("change", () => { if (state) renderTimeline(); });
const requestedDay = new URLSearchParams(location.search).get("date");
const validRequestedDay = /^\d{4}-\d{2}-\d{2}$/.test(requestedDay) && !Number.isNaN(dateOf(requestedDay).valueOf());
if (validRequestedDay || matchMedia("(max-width: 730px)").matches) view.value = "day";
loadWeek(validRequestedDay ? requestedDay : undefined);
setInterval(() => { if (selected && !document.querySelector("dialog[open]") && !document.hidden) loadWeek(selected, true); }, 12_000);
