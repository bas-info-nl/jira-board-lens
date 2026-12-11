const DEFAULTS = { warnDays: 3, staleDays: 7, showDone: false, decorateBoard: true };
const ids = Object.keys(DEFAULTS);

chrome.storage.sync.get(DEFAULTS, (s) => {
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el.type === 'checkbox') el.checked = s[id];
    else el.value = s[id];
    el.addEventListener('change', save);
  }
});

function save() {
  const out = {};
  for (const id of ids) {
    const el = document.getElementById(id);
    out[id] = el.type === 'checkbox' ? el.checked : Math.max(1, parseInt(el.value, 10) || DEFAULTS[id]);
  }
  if (out.staleDays < out.warnDays) out.staleDays = out.warnDays;
  chrome.storage.sync.set(out, () => {
    document.getElementById('staleDays').value = out.staleDays;
    const saved = document.getElementById('saved');
    saved.textContent = 'Saved';
    setTimeout(() => (saved.textContent = ''), 1200);
  });
}
