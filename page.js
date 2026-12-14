
(() => {
  const ZW = ['\u200B', '\u200C', '\u200D', '\u2060'];
  const MARK = /\u2063([\u200B\u200C\u200D\u2060]+)\u2063/;
  const MARKS = new RegExp(MARK.source, 'g');
  const BLANKS = ['', '\u200B']; // tried in order for a comment with only a sticker
  // all of these take $stickerItem; entry story posts also send the text twice, as content and text
  const OPS = ['CREATE_COMMENT', 'CREATE_ENTRYSTORY', 'REPAIR_COMMENT', 'REPAIR_ENTRYSTORY'];
  const TEXT_VARS = ['content', 'text'];
  const decode = (s) => [...s].reduce((n, ch) => n * 4 + ZW.indexOf(ch), 0);

  const attached = new Map(); // token -> { id, url }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.eic !== 'to-page') return;
    if (e.data.type === 'attach') {
      const { token, id, url } = e.data;
      attached.set(token, { id, url });
    }
  });

  const tell = (result, token) => window.postMessage({ eic: 'to-content', type: 'result', result, token }, location.origin);

  function plan(body) {
    if (typeof body !== 'string' || !OPS.some((op) => body.includes(op))) return null;
    if (!body.includes('\u2063') && !body.includes('\\u2063')) return null;
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return null;
    }
    const v = data.variables || {};
    const keys = TEXT_VARS.filter((k) => typeof v[k] === 'string');
    const m = keys.map((k) => v[k].match(MARK)).find(Boolean);
    if (!m) return null;

    const token = decode(m[1]);
    const emo = attached.get(token);
    const texts = Object.fromEntries(keys.map((k) => [k, v[k].replace(MARKS, '').trim()]));
    const eachText = (fn) => Object.fromEntries(keys.map((k) => [k, fn(texts[k])]));
    const send = (vars) => JSON.stringify({ ...data, variables: { ...v, ...vars } });

    // nothing to attach, or entry's own sticker/image is already on it: just drop the marker
    if (!emo) return { token, bodies: [], fallback: send(texts), reason: 'missing' };
    if (v.sticker || v.stickerItem || v.image) return { token, bodies: [], fallback: send(texts), reason: 'taken' };

    const hasText = Object.values(texts).some(Boolean);
    const tries = hasText ? [texts] : BLANKS.map((b) => eachText(() => b));
    const canSticker = /\$stickerItem\b/.test(data.query || '');
    return {
      token,
      id: emo.id,
      bodies: canSticker ? tries.map((t) => send({ ...t, stickerItem: emo.id })) : [],
      fallback: send(eachText((t) => (t ? t + ' ' : '') + emo.url + '#emoticon')),
      reason: 'fallback',
    };
  }

  // the comment or post comes back as data.<operation>.comment / .discuss, or as the payload itself
  async function outcome(res, id) {
    const r = await res.clone().json().catch(() => null);
    const payload = r?.data && Object.values(r.data)[0];
    const item = payload && ('comment' in payload ? payload.comment : 'discuss' in payload ? payload.discuss : payload);
    if (!item || r.errors?.length) return 'failed';
    return item.sticker?.id === id || item.sticker?.filename ? 'ok' : 'dropped';
  }

  const pageFetch = window.fetch;
  window.fetch = async function (input, init) {
    const p = init && plan(init.body);
    if (!p) return pageFetch.apply(this, arguments);

    for (const body of p.bodies) {
      const res = await pageFetch.call(this, input, { ...init, body });
      const result = await outcome(res, p.id);
      // 'failed' means nothing was posted, so the next way can still go out
      if (result !== 'failed') {
        attached.delete(p.token);
        tell(result, p.token);
        return res;
      }
    }

    const res = await pageFetch.call(this, input, { ...init, body: p.fallback });
    attached.delete(p.token);
    tell(p.reason, p.token);
    return res;
  };
})();
