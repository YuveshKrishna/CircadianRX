function escapeHTML(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function normalizeName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, "").trim();
}
function fmtHour(h) {
  h = ((h % 24) + 24) % 24;
  return String(Math.floor(h)).padStart(2, "0") + ":00";
}
function pad2(n) { return String(n).padStart(2, "0"); }

export { escapeHTML, normalizeName, fmtHour, pad2 };
