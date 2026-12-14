(() => {
  const SITE = 'https://playentry.org';
  const SPACE = 'https://space.playentry.org';
  const HOSTS = ['playentry.org', 'www.playentry.org', 'space.playentry.org'];
  const MAX_SIZE = 5 * 1024 * 1024;
  const EMO_TAG = '#emoticon';
  const STICKER_SIZE = 240; // entry's own stickers are 240x240
  const EMOJI_SIZE = 128;
  const MAX_LEN = 500; // entry's comment limit, counted in UTF-16 units
  const LINK_RE = /https?:\/\/(?:www\.|space\.)?playentry\.org\/uploads\/[A-Za-z0-9][A-Za-z0-9/_.-]*(?:#emoticon)?/g;
  const MARK = 'playentry.org/uploads/';
  const EMOJI_RE = /:([^\s:]{1,32}):/g;
  const hasToken = (text) => text.includes(MARK) || /:[^\s:]{1,32}:[\u200B\u200D\uFE0F]{7}/.test(text);

  const defaults = { render: true, buttonOnPosts: true, autoSubmit: false, maxHeight: 320, emoticonSize: 80 };
  let opts = { ...defaults };
  let emoticons = []; // [{ url, id, added }], newest first
  let emoji = []; // [{ name, url, added }], newest first

  const msg = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function el(tag, cls = '', text = '') {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    if (tag === 'button') e.type = 'button';
    return e;
  }

  function uploadUrl(raw, origin) {
    try {
      const u = new URL(raw, SITE);
      if (!HOSTS.includes(u.hostname) || !/^\/uploads\/.+/.test(u.pathname)) return null;
      return (origin || (u.hostname === 'space.playentry.org' ? SPACE : SITE)) + u.pathname;
    } catch {
      return null;
    }
  }

  function nextUser() {
    try {
      const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
      return data.props?.initialState?.common?.user ?? data.props?.pageProps?.initialState?.common?.user ?? null;
    } catch {
      return undefined;
    }
  }

  const isCommentBox = (ta) => /댓글|답글|comment|reply/i.test(ta.placeholder);
  const isPostBox = (ta) => ta.id === 'Write' && !isCommentBox(ta);
  const byText = (root, sel, re) => $$(sel, root).find((e) => re.test(e.textContent.trim()));
  const stickerBtn = (root) => byText(root, 'a[role="button"], button', /스티커|sticker/i);
  const submitBtn = (root) => root && byText(root, 'a, button', /^(등록|post|submit)$/i);

  // <div><div><textarea/></div><div>[스티커] ... [등록]</div></div>
  function toolbarOf(ta) {
    for (let e = ta.parentElement, i = 0; e && i < 4; e = e.parentElement, i++) {
      const next = e.nextElementSibling;
      if (next && stickerBtn(next)) return next;
    }
    return null;
  }

  let toastEl, toastTimer;
  function toast(text, kind = 'info', ms = 2500) {
    if (!toastEl?.isConnected) {
      toastEl = el('div', 'eic-toast');
      toastEl.setAttribute('role', 'status');
      document.body.append(toastEl);
    }
    toastEl.textContent = text;
    toastEl.dataset.kind = kind;
    toastEl.classList.add('eic-toast-show');
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => toastEl.classList.remove('eic-toast-show'), ms);
  }

  // upload

  // workspace pictures live in .../image/, comment pictures (/rest/picture) don't
  function candidates(item, plainFirst = false) {
    const urls = [];
    const add = (raw) => {
      const u = typeof raw === 'string' && uploadUrl(raw, SITE);
      if (u && !urls.includes(u)) urls.push(u);
    };

    const fileurl = item.fileurl || item.fileUrl || item.url;
    if (fileurl && typeof fileurl === 'object') {
      ['original', 'resized', ...Object.keys(fileurl)].forEach((k) => add(fileurl[k]));
    } else {
      add(fileurl);
    }

    const name = item.filename || '';
    if (/^[\w-]{4,}$/.test(name)) {
      const ext = /^(png|jpe?g|gif|webp|svg)$/i.test(item.imageType) ? item.imageType.toLowerCase() : 'png';
      const dir = `/uploads/${name.slice(0, 2)}/${name.slice(2, 4)}`;
      if (plainFirst) add(`${dir}/${name}.${ext}`);
      add(`${dir}/image/${name}.${ext}`);
      add(`${dir}/${name}.${ext}`);
      add(`${dir}/image/${name}.png`);
    }

    // thumbnails last
    return urls.sort((a, b) => a.includes('/thumb/') - b.includes('/thumb/'));
  }

  function loads(src) {
    return new Promise((resolve) => {
      const img = new Image();
      const timer = setTimeout(() => resolve(false), 8000);
      img.onload = () => {
        clearTimeout(timer);
        resolve(img.naturalWidth > 0);
      };
      img.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      img.src = src;
    });
  }

  async function firstWorking(urls) {
    // a new upload can take a second to show up
    for (let i = 1; i <= 3; i++) {
      for (const u of urls) if (await loads(u)) return u;
      await sleep(1200 * i);
    }
    return urls[0];
  }

  class UploadError extends Error {}

  const errorText = (e) => (e instanceof UploadError ? e.message : msg('errUpload', [String(e.message || e)]));

  function authHeaders() {
    const user = nextUser();
    const csrf = document.querySelector('meta[name="csrf-token"]')?.content;
    return { user, csrf, xToken: user?.xToken };
  }

  async function post(path, form) {
    const { user, csrf, xToken } = authHeaders();
    const headers = {};
    if (csrf) headers['csrf-token'] = csrf;
    if (xToken) headers['x-token'] = xToken;

    let res;
    try {
      res = await fetch(location.origin + path, { method: 'POST', body: form, headers, credentials: 'include' });
    } catch (e) {
      throw new UploadError(msg('errUpload', [e.message]));
    }
    const data = await res.json().catch(() => null);

    if (res.status === 401 || res.status === 403) {
      throw new UploadError(user ? msg('errUpload', [`HTTP ${res.status}`]) : msg('errLogin'));
    }
    if (res.status === 413) throw new UploadError(msg('errTooBig'));
    if (!res.ok) {
      throw new UploadError(msg('errUpload', [String(data?.message || data?.error || `HTTP ${res.status}`)]));
    }
    return data;
  }

  // Entry's workspace upload runs entry's image check (xeye) and reports the result.
  async function checkedUpload(file) {
    const form = new FormData();
    form.append('type', 'user');
    form.append('uploadFile0', file, file.name || 'image.png');
    const data = await post('/rest/picture/upload', form);

    const body = data?.uploads ? data : data?.data || data;
    if (body?.xeye && (body.xeye.request || 0) !== (body.xeye.success || 0)) {
      throw new UploadError(msg('errModeration'));
    }
    const item = (body?.uploads || (Array.isArray(body) ? body : []))[0];
    if (!item) throw new UploadError(msg('errUpload', ['empty response']));
    return item;
  }

  async function bestUrl(urls) {
    if (!urls.length) throw new UploadError(msg('errUpload', ['no image url in response']));
    // space.playentry.org serves the same files
    return uploadUrl(await firstWorking(urls), SPACE);
  }

  // for the image button: the posted link
  async function upload(file) {
    return bestUrl(candidates(await checkedUpload(file)));
  }

  // The upload entry's own comment form uses for attached images. Its id is
  // what a comment's sticker points to.
  async function uploadPicture(file) {
    const form = new FormData();
    form.append('file', file, file.name || 'emoticon.png');
    form.append('type', 'notcompress');
    form.append('generateThumb', 'true');
    const data = await post('/rest/picture', form);

    const pic = data?._id ? data : data?.data;
    if (!pic?._id) throw new UploadError(msg('errUpload', ['no picture id']));
    return { id: pic._id, url: await bestUrl(candidates(pic, true)) };
  }

  // Entry's own stickers are 240x240 squares drawn in a 74x74 box, so anything
  // else gets stretched. Fit the image into a transparent square.
  // GIFs are left alone so they keep moving.
  async function fitSquare(file, size) {
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) return file;
    if (file.type === 'image/gif') {
      if (bitmap.width !== bitmap.height) toast(msg('gifNotSquare'), 'info', 5000);
      return file;
    }

    const scale = size / Math.max(bitmap.width, bitmap.height);
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new File([blob], (file.name || 'image').replace(/\.\w+$/, '') + '.png', { type: 'image/png' });
  }

  // comment box buttons

  const svg = (body) =>
    `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const IMAGE_ICON = svg('<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9.5" r="1.8"/><path d="M21 16l-5.2-5.2a1.5 1.5 0 0 0-2.1 0L5 19.5"/>');
  const EMO_ICON = svg('<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="2.6"/>');

  const buttons = new WeakMap(); // textarea -> button wrapper
  const busy = new WeakSet();

  // images go on their own line, emoticons sit inline with the text
  function insertLink(ta, url, sep = '\n') {
    ta.focus();
    const old = ta.value;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const before = old.slice(0, start);
    const after = old.slice(end);
    const text = (before && !/\s$/.test(before) ? sep : '') + url + (after && !/^\s/.test(after) ? sep : '');

    ta.setSelectionRange(start, end);
    // execCommand keeps undo working, and react picks up the input event
    if (!document.execCommand('insertText', false, text) || ta.value === old) {
      ta.value = before + text + after;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    ta.selectionStart = ta.selectionEnd = before.length + text.length;

    if (opts.autoSubmit) {
      const submit = submitBtn(toolbarOf(ta) || ta.parentElement?.parentElement);
      if (submit) setTimeout(() => submit.click(), 200);
    }
  }

  async function handleFile(file, ta) {
    if (!file?.type.startsWith('image/')) return toast(msg('errNotImage'), 'error', 4000);
    if (file.size > MAX_SIZE) return toast(msg('errTooBig'), 'error', 4000);
    if (busy.has(ta)) return;

    const btn = buttons.get(ta)?.querySelector('.eic-img-btn');
    busy.add(ta);
    btn?.setAttribute('aria-busy', 'true');
    toast(msg('uploading'), 'info', 0);

    try {
      const url = await upload(file);
      if (!ta.isConnected) return;
      insertLink(ta, url);
      toast(msg('uploaded'), 'ok');
    } catch (e) {
      console.warn('[entry-image-comments]', e);
      toast(errorText(e), 'error', 6000);
    } finally {
      busy.delete(ta);
      btn?.removeAttribute('aria-busy');
    }
  }

  function pickFiles(multiple, onPick) {
    const input = el('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
    input.multiple = multiple;
    input.onchange = () => onPick([...input.files]);
    input.click();
  }

  // The clipboard can hold an image as an item without listing it in .files.
  // Cells copied from Excel or text from Word come with a picture of
  // themselves too; those should still paste as text.
  function imageFrom(dt, pasting) {
    if (!dt) return null;
    const isImage = (type) => /^image\//.test(type || '');
    const file =
      [...(dt.items || [])].filter((i) => i.kind === 'file' && isImage(i.type)).map((i) => i.getAsFile()).find(Boolean) ||
      [...(dt.files || [])].find((f) => isImage(f.type));
    if (!file) return null;
    if (pasting) {
      const text = (dt.getData('text/plain') || '').trim();
      const html = dt.getData('text/html') || '';
      if (text && !/^(https?|file):\/\/\S+$/.test(text) && !/<img/i.test(html)) return null;
    }
    return file;
  }

  function addButtons(ta) {
    const old = buttons.get(ta);
    if (old?.isConnected) return;
    if (!isCommentBox(ta) && !(opts.buttonOnPosts && isPostBox(ta))) return;

    const wrap = el('div', 'eic-btn-wrap');
    const imgBtn = el('button', 'eic-btn eic-img-btn');
    const emoBtn = el('button', 'eic-btn eic-emo-btn');
    imgBtn.innerHTML = IMAGE_ICON;
    emoBtn.innerHTML = EMO_ICON;
    imgBtn.title = msg('addImage');
    emoBtn.title = msg('emoticons');
    imgBtn.setAttribute('aria-label', imgBtn.title);
    emoBtn.setAttribute('aria-label', emoBtn.title);
    emoBtn.setAttribute('aria-haspopup', 'dialog');
    wrap.append(imgBtn, emoBtn);

    imgBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!busy.has(ta)) pickFiles(false, ([file]) => handleFile(file, ta));
    });
    emoBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel(ta, emoBtn);
    });

    const toolbar = toolbarOf(ta);
    if (toolbar) {
      let sticker = stickerBtn(toolbar);
      while (sticker.parentElement !== toolbar) sticker = sticker.parentElement;
      wrap.classList.add('eic-in-toolbar');
      sticker.after(wrap);
    } else {
      wrap.classList.add('eic-standalone');
      ta.parentElement.after(wrap);
    }
    buttons.set(ta, wrap);

  }

  // Paste and drop are caught on the document, before the page's own handlers
  // get a chance to swallow them.
  function boxFor(target, useFocus) {
    let ta = target?.closest?.('textarea');
    if (!ta && useFocus && document.activeElement instanceof HTMLTextAreaElement) ta = document.activeElement;
    if (!ta) return null;
    addButtons(ta);
    return buttons.has(ta) ? ta : null;
  }

  document.addEventListener(
    'paste',
    (e) => {
      const ta = boxFor(e.target, true);
      const file = ta && imageFrom(e.clipboardData, true);
      if (!file) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      handleFile(file, ta);
    },
    true
  );

  document.addEventListener(
    'dragover',
    (e) => {
      const hasImage = [...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file' && /^image\//.test(i.type));
      if (hasImage && boxFor(e.target)) e.preventDefault();
    },
    true
  );

  document.addEventListener(
    'drop',
    (e) => {
      const ta = boxFor(e.target);
      const file = ta && imageFrom(e.dataTransfer);
      if (!file) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      handleFile(file, ta);
    },
    true
  );

  // emoticons
  //
  // Each one is uploaded twice: once through the workspace upload for entry's
  // image check, then through /rest/picture (what entry's comment form uses)
  // for a picture id. That id is what the comment's sticker points to.

  const pathOf = (url) => new URL(url).pathname;

  function saveEmoticon(record) {
    if (emoticons.some((e) => e.url === record.url)) return false;
    emoticons = [{ ...record, added: Date.now() }, ...emoticons];
    chrome.storage.local.set({ emoticons });
    return true;
  }

  function removeEmoticon(url) {
    emoticons = emoticons.filter((e) => e.url !== url);
    chrome.storage.local.set({ emoticons });
  }

  // emoticons saved by older versions (or whose picture id stopped working) only have a link
  async function ensureId(url) {
    const known = emoticons.find((e) => e.url === url)?.id;
    if (known) return known;
    const blob = await (await fetch(SITE + pathOf(url))).blob();
    const pic = await uploadPicture(new File([blob], pathOf(url).split('/').pop(), { type: blob.type || 'image/png' }));
    emoticons = emoticons.map((e) => (e.url === url ? { ...e, id: pic.id } : e));
    chrome.storage.local.set({ emoticons });
    return pic.id;
  }

  // Attaching: the box gets an invisible marker (so its text is untouched and an
  // emoticon-only comment can still be sent), and page.js swaps the marker for
  // a sticker when the comment goes out.
  const ZW = ['\u200B', '\u200C', '\u200D', '\u2060'];
  const MARK_RE = /\u2063[\u200B\u200C\u200D\u2060]+\u2063/;
  const encode = (n) => '\u2063' + [...n.toString(4)].map((d) => ZW[d]).join('') + '\u2063';

  const attachments = new WeakMap(); // textarea -> { token, marker, preview, url }
  let nextToken = 1;

  // execCommand keeps undo working and react sees the change; it only acts on the focused element
  function replaceRange(ta, start, end, text) {
    const before = ta.value;
    const want = before.slice(0, start) + text + before.slice(end);
    ta.focus();
    ta.setSelectionRange(start, end);
    if (text) document.execCommand('insertText', false, text);
    else document.execCommand('delete');
    if (ta.value !== want) {
      ta.value = want;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function stripMarkers(ta) {
    for (let i = 0, m; i < 10 && (m = MARK_RE.exec(ta.value)); i++) {
      replaceRange(ta, m.index, m.index + m[0].length, '');
    }
  }

  async function attach(ta, emo) {
    let id;
    try {
      id = emo.id || (await ensureId(emo.url));
    } catch (e) {
      return toast(errorText(e), 'error', 6000);
    }
    if (!ta.isConnected) return;

    const token = nextToken++;
    const marker = encode(token);
    window.postMessage({ eic: 'to-page', type: 'attach', token, id, url: emo.url }, location.origin);

    detach(ta);
    ta.focus();
    const caret = ta.selectionStart;
    replaceRange(ta, ta.value.length, ta.value.length, marker);
    ta.setSelectionRange(caret, caret);

    const preview = el('div', 'eic-attach');
    const img = el('img');
    img.src = emo.url;
    img.alt = msg('emoticonAlt');
    const x = el('button', 'eic-attach-x', '×');
    x.title = msg('emoticonDetach');
    x.setAttribute('aria-label', x.title);
    x.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      detach(ta);
      ta.focus();
    };
    preview.append(img, x);
    ours.add(preview);
    (ta.parentElement || ta).after(preview);
    attachments.set(ta, { token, marker, preview, url: emo.url });

    if (opts.autoSubmit) {
      const submit = submitBtn(toolbarOf(ta) || ta.parentElement?.parentElement);
      if (submit) setTimeout(() => submit.click(), 200);
    }
  }

  function detach(ta, keepText = false) {
    const a = attachments.get(ta);
    a?.preview.remove();
    attachments.delete(ta);
    if (!keepText && ta.value.includes('\u2063')) stripMarkers(ta);
  }

  // the marker got deleted along with the text: drop the attachment too
  document.addEventListener('input', (e) => {
    const a = e.target instanceof HTMLTextAreaElement && attachments.get(e.target);
    if (a && !e.target.value.includes(a.marker)) detach(e.target, true);
  });

  function attachmentByToken(token) {
    for (const ta of $$('textarea')) {
      if (attachments.get(ta)?.token === token) return ta;
    }
    return null;
  }

  // custom emoji
  //
  // In the text an emoji is ":name:" followed by a hidden code: the picture's
  // filename written in base 3 with the only invisible characters entry's
  // filter lets through (checked against entry's server: U+200B, U+200D, U+FE0F;
  // every other zero-width character comes back as a prohibited word). People
  // without the extension see ":name:", people with it see the picture.
  // An emoji used again in the same comment doesn't repeat the code.

  const TRITS = ['\u200B', '\u200D', '\uFE0F'];
  const EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'];
  const NAME_OK = /^[\p{L}\p{N}_]{1,24}$/u;

  // how many base-3 digits a base-36 filename of this length needs
  function bodyLength(len) {
    const max = 36n ** BigInt(len);
    let k = 0;
    for (let p = 1n; p < max; p *= 3n) k++;
    return k;
  }

  const toTrits = (n, count) => {
    const out = [];
    for (let i = 0; i < count; i++, n /= 3n) out.unshift(TRITS[Number(n % 3n)]);
    return out.join('');
  };

  // "/uploads/ab/cd/image/abcd....png" -> 3 digits for type, 4 for length, then the filename
  function emojiCode(url) {
    const m = pathOf(url).match(/^\/uploads\/([a-z0-9]{2})\/([a-z0-9]{2})\/(image\/)?([a-z0-9]{4,80})\.(\w+)$/);
    if (!m || m[4].slice(0, 4) !== m[1] + m[2] || !EXTS.includes(m[5])) return null;
    const [, , , sub, file, ext] = m;
    const n = [...file].reduce((acc, ch) => acc * 36n + BigInt(parseInt(ch, 36)), 0n);
    return toTrits(BigInt((sub ? 6 : 0) + EXTS.indexOf(ext)), 3) + toTrits(BigInt(file.length), 4) + toTrits(n, bodyLength(file.length));
  }

  // reads a code starting at text[i]; returns the picture url and where the code ends
  function readEmojiCode(text, i) {
    const digits = (from, count) => {
      let n = 0n;
      for (let k = from; k < from + count; k++) {
        const d = TRITS.indexOf(text[k]);
        if (d < 0) return null;
        n = n * 3n + BigInt(d);
      }
      return n;
    };
    const kind = digits(i, 3);
    const len = digits(i + 3, 4);
    if (kind === null || len === null || kind > 11n || len < 4n || len > 80n) return null;
    const bl = bodyLength(Number(len));
    const n = digits(i + 7, bl);
    if (n === null) return null;
    const file = n.toString(36).padStart(Number(len), '0');
    if (file.length !== Number(len)) return null;
    const ext = EXTS[Number(kind % 6n)];
    const sub = kind >= 6n ? 'image/' : '';
    return { url: `${SPACE}/uploads/${file.slice(0, 2)}/${file.slice(2, 4)}/${sub}${file}.${ext}`, end: i + 7 + bl };
  }

  function uniqueName(raw) {
    let base = (raw || '').replace(/\.\w+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 20);
    if (!NAME_OK.test(base)) base = 'emoji';
    let name = base;
    for (let i = 2; emoji.some((e) => e.name === name); i++) name = base + i;
    return name;
  }

  function saveEmoji(record) {
    if (emoji.some((e) => e.url === record.url)) return false;
    emoji = [{ name: uniqueName(record.name), url: record.url, added: Date.now() }, ...emoji];
    chrome.storage.local.set({ emoji });
    return true;
  }

  function removeEmoji(url) {
    emoji = emoji.filter((e) => e.url !== url);
    chrome.storage.local.set({ emoji });
  }

  const fits = (ta, text) => ta.value.length + text.length <= MAX_LEN;

  // the code only needs to be in the comment once per emoji
  const emojiText = (ta, e) => {
    const code = emojiCode(e.url);
    return ta.value.includes(`:${e.name}:${code}`) ? '' : code;
  };

  function insertEmoji(ta, e) {
    const text = `:${e.name}:` + emojiText(ta, e);
    if (!fits(ta, text)) return toast(msg('emojiTooLong'), 'error', 4000);
    const start = ta.selectionStart;
    replaceRange(ta, start, ta.selectionEnd, text);
    ta.setSelectionRange(start + text.length, start + text.length);
  }

  async function addEmoji(file, name) {
    uploadingEmoji++;
    drawPanel();
    try {
      if (!file.type.startsWith('image/')) throw new UploadError(msg('errNotImage'));
      const square = await fitSquare(file, EMOJI_SIZE);
      if (square.size > MAX_SIZE) throw new UploadError(msg('errTooBig'));
      toast(msg('emojiUploading'), 'info', 0);
      const url = await upload(square); // the checked upload: entry's image check runs on it
      if (!emojiCode(url)) throw new UploadError(msg('errUpload', ['unexpected file name']));
      saveEmoji({ name: name || file.name, url });
      toast(msg('emojiAdded'), 'ok');
    } catch (e) {
      console.warn('[entry-image-comments]', e);
      toast(errorText(e), 'error', 6000);
    }
    uploadingEmoji--;
    drawPanel();
  }

  // typing ":name:" for one of your emoji adds its code right away
  document.addEventListener('input', (e) => {
    const ta = e.target;
    if (!(ta instanceof HTMLTextAreaElement) || !buttons.has(ta) || e.inputType !== 'insertText' || e.data !== ':') return;
    const caret = ta.selectionStart;
    const m = ta.value.slice(0, caret).match(/:([^\s:]{1,32}):$/);
    const found = m && emoji.find((x) => x.name === m[1]);
    if (!found || TRITS.includes(ta.value[caret])) return;
    const code = emojiText(ta, found);
    if (!code) return;
    if (!fits(ta, code)) return toast(msg('emojiTooLong'), 'error', 4000);
    replaceRange(ta, caret, caret, code);
    ta.setSelectionRange(caret + code.length, caret + code.length);
  });

  let panel = null;
  let panelTa = null;
  let panelTab = 'stickers';
  let uploading = 0;
  let uploadingEmoji = 0;

  function togglePanel(ta, btn) {
    const same = panel && panelTa === ta;
    closePanel();
    if (same) return;

    panelTa = ta;
    panel = el('div', 'eic-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', msg('emoticons'));
    document.body.append(panel);
    drawPanel();

    const r = btn.getBoundingClientRect();
    let top = r.bottom + 8;
    if (top + panel.offsetHeight > innerHeight && r.top - panel.offsetHeight - 8 > 0) {
      top = r.top - panel.offsetHeight - 8;
    }
    const left = Math.max(8, Math.min(r.left - 12, innerWidth - panel.offsetWidth - 8));
    panel.style.top = `${top + scrollY}px`;
    panel.style.left = `${left + scrollX}px`;
  }

  function closePanel() {
    panel?.remove();
    panel = panelTa = null;
  }

  function drawPanel() {
    if (!panel) return;

    const tabs = el('div', 'eic-tabs');
    for (const [key, label] of [['stickers', msg('tabStickers')], ['emoji', msg('tabEmoji')]]) {
      const b = el('button', 'eic-tab', label);
      b.setAttribute('aria-pressed', String(panelTab === key));
      b.onclick = () => {
        panelTab = key;
        drawPanel();
      };
      tabs.append(b);
    }
    panel.replaceChildren(tabs, ...(panelTab === 'emoji' ? emojiPane() : stickerPane()));
  }

  function tileDelete(onClick, label) {
    const del = el('button', 'eic-tile-del', '×');
    del.title = label;
    del.setAttribute('aria-label', label);
    del.onclick = () => {
      onClick();
      drawPanel();
    };
    return del;
  }

  function stickerPane() {
    const note = el('p', 'eic-panel-note', msg('emoticonNote'));
    const grid = el('div', 'eic-grid');
    const add = el('button', 'eic-tile eic-tile-add', '+');
    add.title = msg('emoticonAdd');
    add.setAttribute('aria-label', add.title);
    add.onclick = () => pickFiles(true, (files) => addEmoticons(files));
    grid.append(add);

    for (let i = 0; i < uploading; i++) grid.append(el('div', 'eic-tile eic-tile-loading'));

    for (const { url, id } of emoticons) {
      const tile = el('div', 'eic-tile');
      const pick = el('button', 'eic-tile-pick');
      const img = el('img');
      img.src = url;
      img.alt = msg('emoticonAlt');
      img.loading = 'lazy';
      pick.title = msg('emoticonInsert');
      pick.append(img);
      pick.onclick = () => {
        const ta = panelTa;
        closePanel();
        if (ta?.isConnected) attach(ta, { url, id });
      };
      tile.append(pick, tileDelete(() => removeEmoticon(url), msg('emoticonDelete')));
      grid.append(tile);
    }

    const empty = !emoticons.length && !uploading ? [el('p', 'eic-panel-empty', msg('emoticonEmpty'))] : [];
    return [note, grid, ...empty];
  }

  function emojiPane() {
    const note = el('p', 'eic-panel-note', msg('emojiNote'));

    const form = el('div', 'eic-emoji-form');
    const name = el('input', 'eic-emoji-name');
    name.placeholder = msg('emojiNamePlaceholder');
    name.maxLength = 24;
    const add = el('button', 'eic-emoji-add', msg('emojiAdd'));
    add.onclick = () => pickFiles(false, ([file]) => file && addEmoji(file, name.value.trim()));
    form.append(name, add);

    const grid = el('div', 'eic-grid eic-emoji-grid');
    for (let i = 0; i < uploadingEmoji; i++) grid.append(el('div', 'eic-tile eic-tile-loading'));
    for (const e of emoji) {
      const tile = el('div', 'eic-tile');
      const pick = el('button', 'eic-tile-pick');
      const img = el('img');
      img.src = e.url;
      img.alt = `:${e.name}:`;
      img.loading = 'lazy';
      pick.title = `:${e.name}:`;
      pick.append(img);
      // the panel stays open so you can add a few in a row
      pick.onclick = () => panelTa?.isConnected && insertEmoji(panelTa, e);
      tile.append(pick, tileDelete(() => removeEmoji(e.url), msg('emojiDelete')));
      grid.append(tile);
    }

    const empty = !emoji.length && !uploadingEmoji ? [el('p', 'eic-panel-empty', msg('emojiEmpty'))] : [];
    return [note, form, grid, ...empty];
  }

  async function addEmoticons(files, from) {
    uploading += files.length;
    drawPanel();
    for (const file of files) {
      try {
        if (!file.type.startsWith('image/')) throw new UploadError(msg('errNotImage'));
        const sticker = await fitSquare(file, STICKER_SIZE);
        if (sticker.size > MAX_SIZE) throw new UploadError(msg('errTooBig'));
        toast(msg('emoticonUploading'), 'info', 0);
        await checkedUpload(sticker);
        saveEmoticon({ ...(await uploadPicture(sticker)), from });
        toast(msg('emoticonAdded'), 'ok');
      } catch (e) {
        console.warn('[entry-image-comments]', e);
        toast(errorText(e), 'error', 6000);
      }
      uploading--;
      drawPanel();
    }
  }

  // save someone's sticker or emoticon: copy the picture and run it through the same check
  async function saveFrom(src) {
    const url = uploadUrl(src);
    if (!url) return;
    const path = pathOf(url);
    if (emoticons.some((e) => e.from === path || pathOf(e.url) === path)) return toast(msg('emoticonAlready'), 'ok');
    try {
      const blob = await (await fetch(SITE + path)).blob();
      await addEmoticons([new File([blob], path.split('/').pop(), { type: blob.type || 'image/png' })], path);
    } catch (e) {
      toast(errorText(e), 'error', 6000);
    }
  }

  // one floating + button, shown over whichever sticker the mouse is on
  let saveBtn = null;
  let saveImg = null;
  let hideTimer = null;

  function showSave(img) {
    if (!saveBtn) {
      saveBtn = el('button', 'eic-emo-save', '+');
      saveBtn.title = msg('emoticonSave');
      saveBtn.setAttribute('aria-label', saveBtn.title);
      saveBtn.addEventListener('mouseenter', () => clearTimeout(hideTimer));
      saveBtn.addEventListener('mouseleave', hideSave);
      saveBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        saveBtn.hidden = true;
        // emoji only need the link; stickers get copied
        if (saveImg.classList.contains('eic-emoji')) {
          const name = saveImg.alt.replace(/^:|:$/g, '');
          toast(saveEmoji({ name, url: saveImg.src }) ? msg('emojiSaved') : msg('emojiAlready'), 'ok');
          drawPanel();
        } else {
          saveFrom(saveImg.currentSrc || saveImg.src);
        }
      });
      document.body.append(saveBtn);
    }
    clearTimeout(hideTimer);
    const r = img.getBoundingClientRect();
    saveImg = img;
    saveBtn.title = msg(img.classList.contains('eic-emoji') ? 'emojiSave' : 'emoticonSave');
    saveBtn.setAttribute('aria-label', saveBtn.title);
    saveBtn.style.top = `${r.top + scrollY - 6}px`;
    saveBtn.style.left = `${r.right + scrollX - 16}px`;
    saveBtn.hidden = false;
  }

  function hideSave() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => saveBtn && (saveBtn.hidden = true), 250);
  }

  document.addEventListener('mouseover', (e) => {
    const img = e.target.closest?.('img.eic-emoticon, img.eic-emoji, img[alt="sticker"]');
    if (img && !img.closest('.eic-panel') && uploadUrl(img.currentSrc || img.src)) showSave(img);
    else if (saveBtn && e.target !== saveBtn) hideSave();
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.eic !== 'to-content') return;
    const { result, token } = e.data;
    const ta = attachmentByToken(token);
    const url = ta && attachments.get(ta).url;
    if (ta) detach(ta, true);
    // the sticker didn't go through: maybe the picture id is stale, so upload it again next time
    if (result === 'fallback' && url) {
      emoticons = emoticons.map((x) => (x.url === url ? { ...x, id: undefined } : x));
      chrome.storage.local.set({ emoticons });
    }
    if (result === 'fallback') toast(msg('stickerFallback'), 'info', 5000);
    if (result === 'dropped') toast(msg('stickerDropped'), 'error', 5000);
    if (result === 'taken') toast(msg('stickerTaken'), 'info', 5000);
  });

  document.addEventListener(
    'mousedown',
    (e) => {
      if (panel && !panel.contains(e.target) && !e.target.closest?.('.eic-emo-btn')) closePanel();
    },
    true
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel) closePanel();
  });

  // show upload links and custom emoji as images
  //
  // The page is rendered by react, so we never remove its text nodes. The
  // original node keeps the text before the first link and our nodes go after it.

  const converted = new Map(); // react text node -> { added, kept, original }
  const ours = new WeakSet();
  const ignored = new WeakSet();
  const SKIP =
    'textarea, input, script, style, noscript, code, pre, [contenteditable="true"], [contenteditable=""], .eic-toast, .eic-panel, .eic-btn-wrap, .eic-link, .eic-emo-save, .eic-attach, .eic-emoji-wrap';

  function imageEl(src, emoticon, onError) {
    const img = el('img', emoticon ? 'eic-img eic-emoticon' : 'eic-img');
    img.alt = msg(emoticon ? 'emoticonAlt' : 'imageAlt');
    img.loading = 'lazy';
    img.src = src;
    img.addEventListener('error', onError, { once: true });
    return img;
  }

  function imageLink(url, emoticon) {
    const a = el('a', emoticon ? 'eic-link eic-emo' : 'eic-link');
    a.href = url;
    a.title = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.addEventListener('click', (e) => e.stopPropagation());
    a.append(
      imageEl(url, emoticon, () => {
        // not an image, show the plain link instead
        a.classList.add('eic-broken');
        a.textContent = url;
      })
    );
    return a;
  }

  // wrapped so a picture that fails to load can turn back into its name
  function emojiEl(name, url) {
    const span = el('span', 'eic-emoji-wrap');
    const img = el('img', 'eic-emoji');
    img.src = url;
    img.alt = img.title = `:${name}:`;
    img.draggable = false;
    img.addEventListener('error', () => (span.textContent = `:${name}:`), { once: true });
    span.append(img);
    return span;
  }

  function convertText(node) {
    const text = node.data;
    const found = [];
    for (const m of text.matchAll(LINK_RE)) {
      const written = m[0].replace(/[._\-/]+$/, '');
      const url = uploadUrl(written);
      if (url) found.push({ start: m.index, end: m.index + written.length, make: () => imageLink(url, written.endsWith(EMO_TAG)) });
    }
    const named = new Map(); // name -> url, from the coded ones; repeats of a name have no code
    const tokens = [...text.matchAll(EMOJI_RE)].map((m) => ({ m, code: readEmojiCode(text, m.index + m[0].length) }));
    for (const { m, code } of tokens) if (code && !named.has(m[1])) named.set(m[1], code.url);
    for (const { m, code } of tokens) {
      const url = code?.url || named.get(m[1]);
      if (url) found.push({ start: m.index, end: code ? code.end : m.index + m[0].length, make: () => emojiEl(m[1], url) });
    }
    if (!found.length) return;
    found.sort((a, b) => a.start - b.start);

    const parts = [];
    let last = 0;
    for (const f of found) {
      if (f.start < last) continue;
      parts.push(text.slice(last, f.start), f);
      last = f.end;
    }
    parts.push(text.slice(last));

    const kept = parts.shift();
    const added = parts.filter((p) => p !== '').map((p) => (typeof p === 'string' ? document.createTextNode(p) : p.make()));
    added.forEach((n) => ours.add(n));
    converted.set(node, { added, kept, original: text });
    node.data = kept;
    node.after(...added);
  }

  // the site turned the url into a link itself: put the image inside it
  function convertAnchor(node, a) {
    const original = node.data;
    const href = a.getAttribute('href');
    const img = imageEl(uploadUrl(href), href.endsWith(EMO_TAG), () => {
      undo(node);
      ignored.add(node);
      node.data = original;
    });
    ours.add(img);
    a.classList.add('eic-anchor');
    converted.set(node, { added: [img], kept: '', original });
    node.data = '';
    node.after(img);
  }

  function undo(node) {
    converted.get(node)?.added.forEach((n) => n.remove());
    converted.delete(node);
  }

  function convertNode(node) {
    if (converted.has(node) || ignored.has(node) || ours.has(node) || !hasToken(node.data)) return;
    const parent = node.parentElement;
    if (!parent || parent.closest(SKIP)) return;
    const a = parent.closest('a');
    if (a) {
      // no links inside other links (project cards etc.)
      if (uploadUrl(a.getAttribute('href') || '')) convertAnchor(node, a);
      return;
    }
    convertText(node);
  }

  function render(root) {
    if (!opts.render || !root?.isConnected) return;
    if (root.nodeType === Node.TEXT_NODE) return convertNode(root);
    if (root.nodeType !== Node.ELEMENT_NODE || ours.has(root) || root.closest(SKIP)) return;
    if (!hasToken(root.textContent)) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      if (hasToken(walker.currentNode.data)) nodes.push(walker.currentNode);
    }
    nodes.forEach(convertNode);
  }

  // watching the page

  const queue = new Set();
  let timer = null;
  let paused = false;

  function flush() {
    timer = null;
    for (const [node, { added }] of converted) {
      if (!node.isConnected) {
        added.forEach((n) => n.remove());
        converted.delete(node);
      }
    }
    if (panelTa && !panelTa.isConnected) closePanel();
    for (const ta of $$('textarea')) {
      const a = attachments.get(ta);
      if (a && !a.preview.isConnected) (ta.parentElement || ta).after(a.preview);
    }
    $$('textarea').forEach(addButtons);
    queue.forEach(render);
    queue.clear();
  }

  const observer = new MutationObserver((mutations) => {
    if (paused) return;
    for (const m of mutations) {
      if (m.type === 'characterData') {
        const node = m.target;
        const info = converted.get(node);
        // react changed the text (comment edited etc.), redo it
        if (info ? node.data !== info.kept : !ours.has(node) && hasToken(node.data)) {
          undo(node);
          queue.add(node);
        }
        continue;
      }
      m.addedNodes.forEach((n) => ours.has(n) || queue.add(n));
      m.removedNodes.forEach((n) => converted.has(n) && undo(n));
    }
    timer ??= setTimeout(flush, 120);
  });

  function setSizes() {
    const clamp = (v, min, max, fallback) => Math.min(max, Math.max(min, Number(v) || fallback));
    const root = document.documentElement.style;
    root.setProperty('--eic-max-height', `${clamp(opts.maxHeight, 80, 1200, defaults.maxHeight)}px`);
    root.setProperty('--eic-emoticon-size', `${clamp(opts.emoticonSize, 24, 240, defaults.emoticonSize)}px`);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      if (changes.emoticons) emoticons = changes.emoticons.newValue || [];
      if (changes.emoji) emoji = changes.emoji.newValue || [];
      drawPanel();
      return;
    }
    if (area !== 'sync') return;

    const wasOn = opts.render;
    for (const key in changes) opts[key] = changes[key].newValue;
    setSizes();

    if (wasOn && !opts.render) {
      paused = true;
      for (const [node, { original }] of converted) {
        undo(node);
        node.data = original;
      }
      setTimeout(() => {
        observer.takeRecords();
        paused = false;
      });
    } else if (!wasOn && opts.render) {
      queue.add(document.body);
    }
    flush();
  });

  chrome.storage.local.get({ emoticons: [], emoji: [] }, (saved) => {
    emoticons = saved.emoticons;
    emoji = saved.emoji;
  });

  chrome.storage.sync.get(defaults, (saved) => {
    opts = { ...defaults, ...saved };
    setSizes();
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    // give react a moment to hydrate the server-rendered page first
    setTimeout(() => {
      queue.add(document.body);
      flush();
    }, 600);
  });
})();
