const buttons = [...document.querySelectorAll("[data-group]")];
function showGroup(group) {
  for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.group === group));
  for (const service of document.querySelectorAll(".service")) service.hidden = service.dataset.department !== group;
}
for (const button of buttons) button.addEventListener("click", () => showGroup(button.dataset.group));
showGroup("dent");
for (const link of document.querySelectorAll("[data-pick]")) {
  link.addEventListener("click", () => showGroup(link.dataset.pick));
}
function makeElement(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

function catalogueEntry(className, heading, description, draft) {
  const entry = makeElement("details", className);
  const title = document.createElement("summary");
  const plus = makeElement("i", "plus");
  plus.setAttribute("aria-hidden", "true");
  title.append(...heading, plus);
  const detail = makeElement("div", "detail");
  const action = makeElement("button", "pill top-book", "Подобрать время");
  action.type = "button";
  action.dataset.openChat = "";
  action.dataset.draft = draft;
  detail.append(description, action);
  entry.append(title, detail);
  return entry;
}

async function updateCatalogue() {
  const address = location.hostname === "slotpilot-clinic-kema.hardyraspberry16.chatgpt.site"
    ? "http://127.0.0.1:8010/clinic-chat/catalog" : "/clinic-chat/catalog";
  const subtitle = document.querySelector("#services .section-title p");
  try {
    const response = await fetch(address, {signal: AbortSignal.timeout(6000)});
    if (!response.ok) throw Error();
    const data = await response.json();
    const doctors = new Map(data.specialists.map(doctor => [doctor.id, doctor]));
    const prices = new Intl.NumberFormat("ru-RU");
    const services = data.services.map(service => {
      const team = service.specialist_ids.map(id => doctors.get(id));
      const meta = makeElement("span", "meta");
      meta.append(makeElement("span", "duration", service.duration_min + " мин"),
        makeElement("span", "price", prices.format(service.price) + " ₽"));
      const item = catalogueEntry("service", [makeElement("strong", "", service.name), meta],
        makeElement("p", "", "Приём ведут · " + team.map(d => d.name).join(", ")),
        "Хочу записаться на услугу «" + service.name + "». Какие есть свободные даты?");
      item.dataset.department = team.every(d => /косметолог/i.test(d.name)) ? "cos" : "dent";
      return item;
    });
    const days = ["Пн","Вт","Ср","Чт","Пт","Сб","Вс"];
    const profiles = data.specialists.map(doctor => {
      const title = document.createElement("span");
      const parts = doctor.name.match(/^(.*?)\s*\(([^()]*)\)$/);
      title.append(makeElement("b", "", parts ? parts[1] : doctor.name));
      if (parts) title.append(makeElement("small", "", parts[2]));
      const hours = document.createElement("p");
      for (const [day, spans] of Object.entries(doctor.schedule)) {
        if (spans.length) hours.append(days[day] + " · " + spans.map(s => s.start.slice(0,5) + "–" + s.end.slice(0,5)).join(", "), document.createElement("br"));
      }
      hours.append(hours.hasChildNodes() ? "Часовой пояс · " + data.timezone : "Уточните расписание в чате.");
      return catalogueEntry("doc", [title], hours, "Подберите время для записи к врачу: " + doctor.name);
    });
    document.querySelector("#service-list").replaceChildren(...services);
    document.querySelector(".team-grid").replaceChildren(...profiles);
    showGroup(buttons.find(b => b.getAttribute("aria-pressed") === "true").dataset.group);
  } catch {
    subtitle.textContent = "Показан сохранённый каталог. Уточните цены и расписание в регистратуре.";
  }
}
updateCatalogue();
