/*
 * Entry Comment Images — content script for https://playentry.org
 *
 * 1. Adds an "add image" button (plus paste / drag-and-drop) to Entry comment boxes.
 *    The image is uploaded to Entry's own picture endpoint (the same one the
 *    workspace uses), and a https://space.playentry.org/uploads/... link is
 *    inserted into the comment box. (space.playentry.org serves the same files
 *    as playentry.org/uploads.)
 * 2. For anyone running this extension, every space.playentry.org/uploads/... or
 *    playentry.org/uploads/... link shown on the page is displayed as an image
 *    that still works as a link.
 */
(() => {
  'use strict';
  if (window.__entryCommentImagesLoaded) return;
  window.__entryCommentImagesLoaded = true;

  // ---------------------------------------------------------------------------
  // Constants & settings
  // ---------------------------------------------------------------------------
  const ORIGIN = 'https://playentry.org';
  const LINK_ORIGIN = 'https://space.playentry.org'; // origin used in posted links
  const UPLOAD_HOSTS = ['playentry.org', 'www.playentry.org', 'space.playentry.org'];
  const UPLOAD_PATH = '/rest/picture/upload'; // Entry workspace picture upload endpoint
  const MAX_BYTES = 5 * 1024 * 1024; // Entry's limit for image uploads
  const UPLOAD_URL_RE = /https?:\/\/(?:www\.|space\.)?playentry\.org\/uploads\/[A-Za-z0-9][A-Za-z0-9/_.-]*/g;
  const MARKER = 'playentry.org/uploads/'; // also matches space.playentry.org/uploads/

  const DEFAULTS = { render: true, buttonOnPosts: false, autoSubmit: false, maxHeight: 320 };
  let settings = { ...DEFAULTS };

  const t = (key, subs) => {
    try {
      return chrome.i18n.getMessage(key, subs) || key;
    } catch (_) {
      return key;
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // Entry page helpers
  // ---------------------------------------------------------------------------
  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') : null;
  }

  /** undefined = can't tell, null = logged out, object = logged-in user */
  function readNextUser() {
    try {
      const el = document.getElementById('__NEXT_DATA__');
      if (!el) return undefined;
      const d = JSON.parse(el.textContent || '{}');
      const user = d?.props?.initialState?.common?.user ?? d?.props?.pageProps?.initialState?.common?.user;
      return user ?? null;
    } catch (_) {
      return undefined;
    }
  }

  function isCommentBox(ta) {
    return /댓글|답글|comment|reply/i.test(ta.placeholder || '');
  }

  function isPostBox(ta) {
    return ta.id === 'Write' && !isCommentBox(ta);
  }

  function findStickerButton(root) {
    return [...root.querySelectorAll('a[role="button"], button')].find((el) =>
      /스티커|sticker/i.test(el.textContent.trim())
    );
  }

  function findSubmitButton(root) {
    if (!root) return null;
    return [...root.querySelectorAll('a, button')].find((el) =>
      /^(등록|post|submit)$/i.test(el.textContent.trim())
    );
  }

  /**
   * Entry's comment box looks like:
   * <div>
   *   <div><textarea id="Write" placeholder="댓글을 입력해 주세요"></textarea></div>
   *   <div>                                   <- toolbar
   *     <div><a role="button"><span>스티커</span></a></div>   (float: left)
   *     <span><a>등록</a></span>                              (float: right)
   *   </div>
   * </div>
   */
  function findToolbar(ta) {
    let node = ta.parentElement;
    for (let i = 0; i < 4 && node; i++) {
      const sib = node.nextElementSibling;
      if (sib && findStickerButton(sib)) return sib;
      node = node.parentElement;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------------
  let toastEl = null;
  let toastTimer = null;
  function toast(message, kind = 'info', duration = 2500) {
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement('div');
      toastEl.className = 'eic-toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.dataset.kind = kind;
    toastEl.classList.add('eic-toast-show');
    clearTimeout(toastTimer);
    if (duration > 0) {
      toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('eic-toast-show'), duration);
    }
  }

  // ---------------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------------
  class UploadError extends Error {}

  /**
   * Returns an https URL for an Entry upload, or null if `raw` isn't one.
   * Keeps space.playentry.org links on that host unless `origin` forces one.
   */
  function toUploadUrl(raw, origin) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const u = new URL(raw, ORIGIN);
      if (!UPLOAD_HOSTS.includes(u.hostname)) return null;
      if (!u.pathname.startsWith('/uploads/') || u.pathname.length <= '/uploads/'.length) return null;
      const host = origin || (u.hostname === 'space.playentry.org' ? LINK_ORIGIN : ORIGIN);
      return host + u.pathname;
    } catch (_) {
      return null;
    }
  }

  /** Possible image URLs (on playentry.org, for probing) for one upload item, best guess first. */
  function urlCandidates(item) {
    const out = [];
    const push = (raw) => {
      const u = toUploadUrl(raw, ORIGIN);
      if (u && !out.includes(u)) out.push(u);
    };

    const fileurl = item.fileurl || item.fileUrl || item.url;
    if (typeof fileurl === 'string') push(fileurl);
    else if (fileurl && typeof fileurl === 'object') {
      ['original', 'resized', 'image', 'url'].forEach((k) => push(fileurl[k]));
      Object.values(fileurl).forEach(push);
    }

    const fn = item.filename || item.fileName;
    if (typeof fn === 'string' && /^[A-Za-z0-9_-]{4,}$/.test(fn)) {
      const type = String(item.imageType || '').toLowerCase();
      const ext = /^(png|jpe?g|gif|webp|svg)$/.test(type) ? type : 'png';
      const a = fn.slice(0, 2);
      const b = fn.slice(2, 4);
      // Same layout Entry's editor uses: /uploads/ab/cd/image/abcd....png
      push(`/uploads/${a}/${b}/image/${fn}.${ext}`);
      push(`/uploads/${a}/${b}/${fn}.${ext}`);
      if (ext !== 'png') push(`/uploads/${a}/${b}/image/${fn}.png`);
    }

    // Thumbnails are a last resort.
    return [...out.filter((u) => !u.includes('/thumb/')), ...out.filter((u) => u.includes('/thumb/'))];
  }

  function probeImage(url, timeout = 8000) {
    return new Promise((resolve) => {
      const img = new Image();
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        img.onload = img.onerror = null;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeout);
      img.onload = () => finish(img.naturalWidth > 0);
      img.onerror = () => finish(false);
      img.src = url;
    });
  }

  async function firstLoadable(candidates) {
    // A freshly uploaded image can take a moment to become available.
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const url of candidates) {
        if (await probeImage(url)) return url;
      }
      await sleep(1200 * (attempt + 1));
    }
    return candidates[0];
  }

  async function uploadImage(file) {
    const form = new FormData();
    form.append('type', 'user');
    form.append('uploadFile0', file, file.name || 'image.png');

    const headers = {};
    const csrf = getCsrfToken();
    if (csrf) headers['csrf-token'] = csrf;
    const user = readNextUser();
    if (user && user.xToken) headers['x-token'] = user.xToken;

    let res;
    try {
      res = await fetch(new URL(UPLOAD_PATH, location.origin).href, {
        method: 'POST',
        body: form,
        headers,
        credentials: 'include',
      });
    } catch (err) {
      throw new UploadError(t('errUpload', [String(err && err.message ? err.message : err)]));
    }

    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      /* not JSON */
    }

    if (res.status === 401 || res.status === 403) {
      throw new UploadError(user ? t('errUpload', [`HTTP ${res.status}`]) : t('errLogin'));
    }
    if (!res.ok) {
      const detail = (data && (data.message || data.error)) || `HTTP ${res.status}`;
      throw new UploadError(t('errUpload', [String(detail)]));
    }

    const body = data && data.data && !data.uploads ? data.data : data;
    const uploads = (body && body.uploads) || (Array.isArray(body) ? body : []);
    const xeye = body && body.xeye;
    if (xeye && (xeye.request || 0) !== (xeye.success || 0)) {
      throw new UploadError(t('errModeration'));
    }
    const item = uploads[0];
    if (!item) throw new UploadError(t('errUpload', ['empty response']));

    const candidates = urlCandidates(item);
    if (!candidates.length) throw new UploadError(t('errUpload', ['no image URL in response']));
    const found = await firstLoadable(candidates);
    // Post the link on space.playentry.org, which serves the same /uploads/ files.
    return toUploadUrl(found, LINK_ORIGIN);
  }

  // ---------------------------------------------------------------------------
  // Comment box integration
  // ---------------------------------------------------------------------------
  const IMAGE_ICON =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9.5" r="1.8"/>' +
    '<path d="M21 16l-5.2-5.2a1.5 1.5 0 0 0-2.1 0L5 19.5"/></svg>';

  const enhanced = new WeakMap(); // textarea -> button holder element
  const busy = new WeakSet();

  function insertIntoTextarea(ta, url) {
    ta.focus();
    const value = ta.value;
    const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : value.length;
    const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : value.length;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const text = (before && !/\s$/.test(before) ? '\n' : '') + url + (after && !/^\s/.test(after) ? '\n' : '');

    let ok = false;
    try {
      ta.setSelectionRange(start, end);
      // Keeps undo history and fires a real input event that React picks up.
      ok = document.execCommand('insertText', false, text);
    } catch (_) {
      ok = false;
    }
    if (!ok || ta.value === value) {
      // From the content script's isolated world this bypasses React's value
      // tracker, so the input event below is seen as a real change.
      ta.value = before + text + after;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const caret = before.length + text.length;
    try {
      ta.setSelectionRange(caret, caret);
    } catch (_) {
      /* ignore */
    }
  }

  async function handleFile(file, ta, btn) {
    if (!file || !/^image\//.test(file.type)) {
      toast(t('errNotImage'), 'error', 4000);
      return;
    }
    if (file.size > MAX_BYTES) {
      toast(t('errTooBig'), 'error', 4000);
      return;
    }
    if (busy.has(ta)) return;
    busy.add(ta);
    if (btn) btn.setAttribute('aria-busy', 'true');
    toast(t('uploading'), 'info', 0);
    try {
      const url = await uploadImage(file);
      if (!ta.isConnected) return;
      insertIntoTextarea(ta, url);
      toast(t('uploaded'), 'ok', 2500);
      if (settings.autoSubmit) {
        const submit = findSubmitButton(findToolbar(ta) || ta.parentElement?.parentElement);
        if (submit) setTimeout(() => submit.click(), 200);
      }
    } catch (err) {
      const msg = err instanceof UploadError ? err.message : t('errUpload', [String(err && err.message ? err.message : err)]);
      toast(msg, 'error', 6000);
      console.warn('[Entry Comment Images]', err);
    } finally {
      busy.delete(ta);
      if (btn) btn.removeAttribute('aria-busy');
    }
  }

  function pickFile(ta, btn) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
    input.className = 'eic-hidden-input';
    input.addEventListener(
      'change',
      () => {
        const file = input.files && input.files[0];
        input.remove();
        if (file) handleFile(file, ta, btn);
      },
      { once: true }
    );
    document.body.appendChild(input);
    input.click();
    // If the dialog is cancelled the input just stays detached-ish; clean up later.
    setTimeout(() => input.isConnected && !input.files?.length && input.remove(), 60000);
  }

  function imageFromTransfer(dt, isPaste) {
    if (!dt) return null;
    const files = [...(dt.files || [])].filter((f) => /^image\//.test(f.type));
    if (!files.length) return null;
    // Spreadsheet/Word copies carry an image *and* text: let those paste as text.
    if (isPaste && (dt.getData('text/plain') || '').trim()) return null;
    return files[0];
  }

  function makeButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'eic-btn';
    btn.title = t('addImage');
    btn.setAttribute('aria-label', t('addImage'));
    btn.innerHTML = IMAGE_ICON;
    return btn;
  }

  function enhanceTextarea(ta) {
    const existing = enhanced.get(ta);
    if (existing && existing.isConnected) return;
    if (!isCommentBox(ta) && !(settings.buttonOnPosts && isPostBox(ta))) return;

    const btn = makeButton();
    const holder = document.createElement('div');
    holder.className = 'eic-btn-wrap';
    holder.appendChild(btn);

    const toolbar = findToolbar(ta);
    if (toolbar) {
      holder.classList.add('eic-in-toolbar');
      let wrap = findStickerButton(toolbar);
      while (wrap && wrap.parentElement !== toolbar) wrap = wrap.parentElement;
      if (wrap) wrap.after(holder);
      else toolbar.prepend(holder);
    } else {
      holder.classList.add('eic-standalone');
      (ta.parentElement || ta).after(holder);
    }

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!busy.has(ta)) pickFile(ta, btn);
    });

    if (!existing) {
      // Listeners on the textarea itself are only attached once.
      ta.addEventListener('paste', (e) => {
        const file = imageFromTransfer(e.clipboardData, true);
        if (file) {
          e.preventDefault();
          handleFile(file, ta, enhanced.get(ta)?.querySelector('.eic-btn'));
        }
      });
      ta.addEventListener('dragover', (e) => {
        if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file' && /^image\//.test(i.type))) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      });
      ta.addEventListener('drop', (e) => {
        const file = imageFromTransfer(e.dataTransfer, false);
        if (file) {
          e.preventDefault();
          e.stopPropagation();
          handleFile(file, ta, enhanced.get(ta)?.querySelector('.eic-btn'));
        }
      });
    }
    enhanced.set(ta, holder);
  }

  function scanTextareas() {
    document.querySelectorAll('textarea').forEach(enhanceTextarea);
  }

  // ---------------------------------------------------------------------------
  // Rendering upload links as images
  // ---------------------------------------------------------------------------
  // The page is React-rendered, so the original text node is never removed:
  // it keeps the text before the first link, and our nodes are inserted after it.
  const records = new Map(); // React-owned text node -> { inserted: Node[], kept: string, source: string }
  const ownNodes = new WeakSet();
  const SKIP_SELECTOR =
    'textarea, input, script, style, noscript, code, pre, [contenteditable="true"], [contenteditable=""], .eic-toast, .eic-btn-wrap, .eic-link';

  function makeImage(url, onFail) {
    const img = document.createElement('img');
    img.className = 'eic-img';
    img.alt = t('imageAlt');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = url;
    img.addEventListener('error', onFail, { once: true });
    return img;
  }

  function makeImageLink(url) {
    const a = document.createElement('a');
    a.className = 'eic-link';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.title = url;
    a.addEventListener('click', (e) => e.stopPropagation());
    a.appendChild(
      makeImage(url, () => {
        // Not an image after all: fall back to a plain link.
        a.classList.add('eic-broken');
        a.textContent = url;
      })
    );
    return a;
  }

  function trimUrl(raw) {
    return raw.replace(/[._\-/]+$/, '');
  }

  function splitTextNode(node) {
    const text = node.data;
    const parts = [];
    let last = 0;
    let m;
    UPLOAD_URL_RE.lastIndex = 0;
    while ((m = UPLOAD_URL_RE.exec(text))) {
      const written = trimUrl(m[0]);
      const url = toUploadUrl(written);
      if (!url) continue;
      if (m.index > last) parts.push(text.slice(last, m.index));
      parts.push({ url });
      last = m.index + written.length;
      UPLOAD_URL_RE.lastIndex = last;
    }
    if (!parts.some((p) => typeof p === 'object')) return;
    if (last < text.length) parts.push(text.slice(last));

    const kept = typeof parts[0] === 'string' ? parts.shift() : '';
    const inserted = parts.map((p) => {
      const n = typeof p === 'string' ? document.createTextNode(p) : makeImageLink(p.url);
      ownNodes.add(n);
      return n;
    });
    records.set(node, { inserted, kept, source: text });
    node.data = kept;
    node.after(...inserted);
  }

  /** If Entry itself turned the URL into an <a>, put the image inside that link. */
  function decorateAnchorText(node, anchor) {
    const url = toUploadUrl(anchor.getAttribute('href') || '');
    if (!url || !node.data.includes(MARKER)) return;
    const source = node.data;
    const img = makeImage(url, () => {
      undoRecord(node);
      ignored.add(node);
      node.data = source;
    });
    ownNodes.add(img);
    anchor.classList.add('eic-anchor');
    records.set(node, { inserted: [img], kept: '', source });
    node.data = '';
    node.after(img);
  }

  const ignored = new WeakSet();

  function undoRecord(node) {
    const rec = records.get(node);
    if (!rec) return;
    records.delete(node);
    rec.inserted.forEach((n) => n.remove());
  }

  function processTextNode(node) {
    if (records.has(node) || ignored.has(node) || ownNodes.has(node)) return;
    if (!node.data || !node.data.includes(MARKER)) return;
    const parent = node.parentElement;
    if (!parent || parent.closest(SKIP_SELECTOR)) return;
    const anchor = parent.closest('a');
    if (anchor) {
      if (toUploadUrl(anchor.getAttribute('href') || '')) decorateAnchorText(node, anchor);
      return; // never nest links inside other links (e.g. project cards)
    }
    splitTextNode(node);
  }

  function renderIn(root) {
    if (!settings.render || !root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      processTextNode(root);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
    if (root.nodeType === Node.ELEMENT_NODE && (ownNodes.has(root) || root.closest(SKIP_SELECTOR))) return;
    if (!(root.textContent || '').includes(MARKER)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const found = [];
    let n;
    while ((n = walker.nextNode())) {
      if (n.data.includes(MARKER)) found.push(n);
    }
    found.forEach(processTextNode);
  }

  function sweepRecords() {
    for (const [node, rec] of records) {
      if (!node.isConnected) {
        rec.inserted.forEach((n) => n.isConnected && n.remove());
        records.delete(node);
      }
    }
  }

  function revertAll() {
    for (const [node, rec] of [...records]) {
      undoRecord(node);
      node.data = rec.source;
    }
  }

  // ---------------------------------------------------------------------------
  // Observation
  // ---------------------------------------------------------------------------
  const pending = new Set();
  let flushTimer = null;
  let reverting = false;

  function schedule() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 120);
  }

  function flush() {
    flushTimer = null;
    sweepRecords();
    scanTextareas();
    const roots = [...pending];
    pending.clear();
    roots.forEach((r) => r && r.isConnected && renderIn(r));
  }

  const observer = new MutationObserver((mutations) => {
    if (reverting) return;
    for (const m of mutations) {
      if (m.type === 'characterData') {
        const node = m.target;
        const rec = records.get(node);
        if (rec) {
          if (node.data !== rec.kept) {
            // React changed the text (e.g. comment edited): redo this node.
            undoRecord(node);
            pending.add(node);
          }
        } else if (!ownNodes.has(node) && node.data && node.data.includes(MARKER)) {
          pending.add(node);
        }
        continue;
      }
      for (const n of m.addedNodes) {
        if (ownNodes.has(n)) continue;
        pending.add(n);
      }
      if (m.removedNodes.length) {
        for (const n of m.removedNodes) {
          if (records.has(n)) undoRecord(n);
        }
      }
    }
    schedule();
  });

  function applyMaxHeight() {
    const h = Math.max(80, Math.min(1200, Number(settings.maxHeight) || DEFAULTS.maxHeight));
    document.documentElement.style.setProperty('--eic-max-height', `${h}px`);
  }

  function start() {
    applyMaxHeight();
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    // Small delay so we don't touch server-rendered markup before React hydrates it.
    setTimeout(() => {
      pending.add(document.body);
      flush();
    }, 600);
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.sync.get(DEFAULTS, (s) => {
          settings = { ...DEFAULTS, ...(s || {}) };
          resolve();
        });
      } catch (_) {
        resolve();
      }
    });
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      const wasRender = settings.render;
      for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
      applyMaxHeight();
      if (wasRender && !settings.render) {
        reverting = true;
        revertAll();
        // Let the observer drain our own mutations before re-enabling it.
        setTimeout(() => {
          observer.takeRecords();
          reverting = false;
        }, 0);
      } else if (!wasRender && settings.render) {
        pending.add(document.body);
        schedule();
      }
      scanTextareas();
    });
  } catch (_) {
    /* not running as an extension */
  }

  loadSettings().then(start);
})();
