"use strict";

const themeKey = "slotpilot.theme";
const root = document.documentElement;

try {
  if (localStorage.getItem(themeKey) === "light") root.dataset.theme = "light";
} catch {
  // The theme still works for the current page if storage is unavailable.
}

document.addEventListener("DOMContentLoaded", () => {
  const button = document.querySelector("[data-theme-toggle]");
  if (!button) return;
  const updateLabel = () => {
    const light = root.dataset.theme === "light";
    button.textContent = light ? "Тёмная тема" : "Светлая тема";
    button.title = "Переключить тему админки";
  };
  updateLabel();
  button.addEventListener("click", () => {
    const theme = root.dataset.theme === "light" ? "dark" : "light";
    root.dataset.theme = theme;
    try {
      localStorage.setItem(themeKey, theme);
    } catch {
      // The selected theme remains applied to the open page.
    }
    updateLabel();
  });
});
