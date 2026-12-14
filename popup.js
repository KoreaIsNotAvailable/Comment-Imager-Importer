const DEFAULTS = { render: true, buttonOnPosts: true, autoSubmit: false, maxHeight: 320, emoticonSize: 80 };

document.querySelectorAll('[data-i18n]').forEach((el) => {
  const msg = chrome.i18n.getMessage(el.dataset.i18n);
  if (msg) el.textContent = msg;
});

const $ = (id) => document.getElementById(id);
const saved = $('saved');
let savedTimer = null;

function save(patch) {
  chrome.storage.sync.set(patch, () => {
    saved.hidden = false;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => (saved.hidden = true), 2500);
  });
}

chrome.storage.sync.get(DEFAULTS, (s) => {
  for (const key of ['render', 'buttonOnPosts', 'autoSubmit']) {
    $(key).checked = !!s[key];
    $(key).addEventListener('change', (e) => save({ [key]: e.target.checked }));
  }

  for (const key of ['maxHeight', 'emoticonSize']) {
    const range = $(key);
    const out = $(`${key}Out`);
    range.value = s[key];
    out.textContent = `${s[key]}px`;
    range.addEventListener('input', () => (out.textContent = `${range.value}px`));
    range.addEventListener('change', () => save({ [key]: Number(range.value) }));
  }
});
