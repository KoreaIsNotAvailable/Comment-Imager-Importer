const DEFAULTS = { render: true, buttonOnPosts: false, autoSubmit: false, maxHeight: 320 };

document.querySelectorAll('[data-i18n]').forEach((el) => {
  const msg = chrome.i18n.getMessage(el.dataset.i18n);
  if (msg) el.textContent = msg;
});

const $ = (id) => document.getElementById(id);
const saved = $('saved');
let savedTimer = null;

function showSaved() {
  saved.hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.hidden = true), 2500);
}

function save(patch) {
  chrome.storage.sync.set(patch, showSaved);
}

chrome.storage.sync.get(DEFAULTS, (s) => {
  for (const key of ['render', 'buttonOnPosts', 'autoSubmit']) {
    $(key).checked = !!s[key];
    $(key).addEventListener('change', (e) => save({ [key]: e.target.checked }));
  }
  const range = $('maxHeight');
  const out = $('maxHeightOut');
  range.value = s.maxHeight;
  out.textContent = `${s.maxHeight}px`;
  range.addEventListener('input', () => (out.textContent = `${range.value}px`));
  range.addEventListener('change', () => save({ maxHeight: Number(range.value) }));
});
