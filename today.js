/**
 * One-tap daily posting: one screen with today's picture, the text and one Approve button.
 * Nothing is published without a tap on Approve by the signed-in owner.
 */
const crypto = require('crypto');
const LINKEDIN_VERSION = process.env.LINKEDIN_VERSION || '202609';
const IMAGE_MODEL = process.env.TODAY_IMAGE_MODEL || 'gemini-nano-banana-2.1';
const MAX_PICTURES_PER_DAY = Number(process.env.MAX_PICTURES_PER_DAY || 6);

// LinkedIn reads these characters as code inside the post text, so each one is escaped.
function escapeCommentary(t) { return String(t).replace(/[\\|{}@\[\]()<>#*_~]/g, c => '\\' + c); }
function dubaiDate(d) { return new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' }); }
// Finds the picture in either shape Google's service answers with.
function findImage(x) {
  if (!x || typeof x !== 'object') return null;
  const mime = x.mimeType || x.mime_type || '';
  if (typeof x.data === 'string' && x.data.length > 100 && (/^image\//.test(mime) || x.type === 'image')) return { data: x.data, mime: mime || 'image/png' };
  for (const k of Object.keys(x)) { const r = findImage(x[k]); if (r) return r; }
  return null;
}
function imageType(buf) { return buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : 'image/png'; }

function mount(app, d) {
  const { auth, fetch, getDrafts, saveDrafts, getToken, importSeries, createVisualPrompt, naturalStyle,
    saveImage, loadImage, checkImage, getMeta, saveMeta } = d;
  const busy = new Map(); // draft id -> what is happening right now
  const errors = new Map();
  const publishing = new Set();

  const series = () => getDrafts().filter(x => x.day).sort((a, b) => (a.order || 0) - (b.order || 0));
  const isDone = x => x.status === 'posted' || x.status === 'skipped';
  const nextDraft = () => series().find(x => !isDone(x)) || null;
  const postedToday = () => getDrafts().some(x => x.status === 'posted' && x.postedAt && dubaiDate(x.postedAt) === dubaiDate());
  const linkedin = () => {
    const t = getToken();
    if (!t) return { ok: false, reason: 'LinkedIn is not connected.' };
    if (t.expires_at && t.expires_at < Date.now() + 60000) return { ok: false, reason: 'The LinkedIn sign-in has expired.' };
    return { ok: true, name: t.name || null, daysLeft: t.expires_at ? Math.floor((t.expires_at - Date.now()) / 86400000) : null };
  };

  async function googlePicture(prompt) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('No Google picture key is set on the server.');
    const base = (process.env.GOOGLE_AI_BASE || 'https://generativelanguage.googleapis.com/v1beta');
    const tries = [
      [`${base}/interactions`, { model: IMAGE_MODEL, input: [{ type: 'text', text: prompt }], response_format: { type: 'image', aspect_ratio: '4:5', image_size: '1K' } }],
      [`${base}/models/${IMAGE_MODEL}:generateContent`, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '4:5' } } }]
    ];
    let last = 'no answer';
    for (const [url, body] of tries) {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        const img = findImage(j);
        if (img) return Buffer.from(img.data, 'base64');
        last = 'Google sent no picture back.';
        break; // it answered and may have charged: do not pay twice
      }
      last = (j.error && j.error.message) || `Google answered ${r.status}`;
      if (![400, 404, 405].includes(r.status)) break; // key, billing or limit problem: the other route will not help
    }
    throw new Error(last);
  }
  function countPicture() {
    const m = getMeta(), day = dubaiDate();
    const n = m.picDay === day ? (m.picCount || 0) : 0;
    if (n >= MAX_PICTURES_PER_DAY) throw new Error(`Daily limit of ${MAX_PICTURES_PER_DAY} pictures reached. Add your own photo, or try again tomorrow.`);
    saveMeta({ ...m, picDay: day, picCount: n + 1 });
  }
  const find = id => getDrafts().find(x => x.id === id);
  function change(id, fields) { const all = getDrafts(), x = all.find(y => y.id === id); if (x) { Object.assign(x, fields); saveDrafts(all); } return x; }

  async function makePicture(id) {
    if (busy.has(id)) return;
    busy.set(id, 'Making the picture'); errors.delete(id);
    try {
      let x = find(id);
      if (!x.todayPrompt) {
        const sink = {};
        const simple = await createVisualPrompt(x.text, sink);
        // one subject in one state: with a before/after pair, show the correct result
        const p = sink.panels && sink.panels.length ? sink.panels[sink.panels.length - 1].prompt : simple;
        if (!p || p === x.text) throw new Error('The picture description could not be written.');
        x = change(id, { todayPrompt: String(p).trim() + ' ' + naturalStyle.replace(/square 1:1 frame/i, 'vertical 4:5 frame'), facts: sink.facts || x.facts || null });
      }
      let prompt = x.todayPrompt;
      for (let attempt = 0; attempt < 2; attempt++) {
        countPicture();
        const buf = await googlePicture(prompt);
        const name = `${id}-${Date.now()}.png`;
        await saveImage(name, buf);
        const cur = find(id); if (!cur || isDone(cur)) return;
        change(id, { imageUrl: '/images/' + name, check: null });
        busy.set(id, 'Checking the picture');
        let c = null; try { c = await checkImage(find(id)); } catch (e) { console.error('picture check failed: ' + e.message); }
        const ok = c ? String(c.verdict).toUpperCase() === 'PASS' : null;
        change(id, { check: { ok, note: c && c.issues ? c.issues.slice(0, 2).join(' ') : '' } });
        if (ok !== false || !c.stronger_prompt || attempt) break;
        prompt = c.stronger_prompt; busy.set(id, 'Making a better picture');
      }
    } catch (e) { console.error('today picture failed: ' + e.message); errors.set(id, e.message); }
    finally { busy.delete(id); }
  }

  async function publish(x) {
    const t = getToken();
    const headers = { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json', 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' };
    const buf = await loadImage(x.imageUrl);
    if (!buf) throw new Error('The picture is no longer stored. Make another one.');
    const init = await fetch('https://api.linkedin.com/rest/images?action=initializeUpload', { method: 'POST', headers, body: JSON.stringify({ initializeUploadRequest: { owner: t.person_urn } }) });
    const ij = await init.json().catch(() => ({}));
    if (!init.ok || !ij.value) throw new Error('LinkedIn did not accept the picture: ' + (ij.message || init.status));
    const up = await fetch(ij.value.uploadUrl, { method: 'PUT', headers: { Authorization: headers.Authorization, 'Content-Type': imageType(buf) }, body: buf });
    if (!up.ok) throw new Error('The picture did not upload to LinkedIn (' + up.status + ').');
    const r = await fetch('https://api.linkedin.com/rest/posts', { method: 'POST', headers, body: JSON.stringify({
      author: t.person_urn, commentary: escapeCommentary(x.text), visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      content: { media: { altText: x.title || 'Kitchen photo', id: ij.value.image } }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false }) });
    if (!r.ok) throw new Error('LinkedIn refused the post: ' + (await r.text()).slice(0, 200));
    return r.headers.get('x-restli-id') || r.headers.get('x-linkedin-id') || null;
  }

  function view() {
    const all = series(), x = nextDraft(), m = getMeta();
    return {
      ready: !!m.started, linkedin: linkedin(), postedToday: postedToday(), lastPost: m.lastPost || null,
      done: all.filter(isDone).length, total: all.length,
      days: m.started ? undefined : all.map(y => ({ order: y.order, label: `${y.day}: ${y.title}` })),
      post: x && { id: x.id, day: x.day, title: x.title, text: x.text, imageUrl: x.imageUrl || null, check: x.check || null,
        busy: busy.get(x.id) || null, error: errors.get(x.id) || null, unsure: !!x.unsure }
    };
  }
  const current = (req, res) => {
    const x = find(req.params.id);
    if (!x || isDone(x)) { res.status(409).json({ error: 'This post is already done. The page will refresh.', view: view() }); return null; }
    if (publishing.has(x.id)) { res.status(409).json({ error: 'This post is being published right now.' }); return null; }
    return x;
  };

  app.get('/today', auth, (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(require('path').join(__dirname, 'today.html')); });
  app.get('/api/today', auth, (req, res) => { if (!series().length) importSeries(); res.set('Cache-Control', 'no-store'); res.json(view()); });
  app.post('/api/today/start', auth, (req, res) => {
    const upTo = Number(req.body.upTo), also = Array.isArray(req.body.also) ? req.body.also.map(Number) : [];
    if (!Number.isInteger(upTo)) return res.status(400).json({ error: 'Choose the last day you posted.' });
    const all = getDrafts();
    all.forEach(x => { if (x.day && !isDone(x) && (x.order <= upTo || also.includes(x.order))) x.status = 'skipped'; else if (x.day && !isDone(x)) { x.imageUrl = null; x.check = null; } });
    saveDrafts(all); saveMeta({ ...getMeta(), started: true });
    res.json(view());
  });
  app.post('/api/today/:id/picture', auth, (req, res) => {
    const x = current(req, res); if (!x) return;
    makePicture(x.id); res.json(view());
  });
  app.post('/api/today/:id/own-picture', auth, async (req, res) => {
    const x = current(req, res); if (!x) return;
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.data || ''));
    if (!m) return res.status(400).json({ error: 'Choose a photo.' });
    if (busy.has(x.id)) return res.status(409).json({ error: 'Wait until the current picture is finished.' });
    const name = `${x.id}-${Date.now()}.png`;
    await saveImage(name, Buffer.from(m[2], 'base64'));
    errors.delete(x.id); change(x.id, { imageUrl: '/images/' + name, check: null }); res.json(view());
  });
  app.post('/api/today/:id/text', auth, (req, res) => {
    const x = current(req, res); if (!x) return;
    const text = String(req.body.text || '').trim();
    if (!text || text.length > 2900) return res.status(400).json({ error: 'The text must be between 1 and 2,900 characters.' });
    change(x.id, { text }); res.json(view());
  });
  app.post('/api/today/:id/approve', auth, async (req, res) => {
    const x = current(req, res); if (!x) return;
    if (busy.has(x.id)) return res.status(409).json({ error: 'The picture is still being made.' });
    if (!x.imageUrl) return res.status(400).json({ error: 'There is no picture yet.' });
    if (req.body.imageUrl !== x.imageUrl || req.body.text !== x.text) return res.status(409).json({ error: 'The post changed since you looked at it. Check it again, then approve.', view: view() });
    const l = linkedin(); if (!l.ok) return res.status(400).json({ error: l.reason });
    if (x.unsure && !req.body.sure) return res.status(409).json({ error: 'unsure' });
    publishing.add(x.id);
    try {
      change(x.id, { unsure: true }); // if the connection drops half-way, the page asks before posting twice
      const urn = await publish(x);
      change(x.id, { status: 'posted', postedAt: new Date().toISOString(), linkedinId: urn, unsure: false });
      saveMeta({ ...getMeta(), lastPost: { day: x.day, at: new Date().toISOString(), url: urn ? 'https://www.linkedin.com/feed/update/' + urn + '/' : null } });
      res.json({ ok: true, ...view() });
    } catch (e) {
      console.error('publish failed: ' + e.message);
      if (/^(LinkedIn (did not accept|refused)|The picture)/.test(e.message)) change(x.id, { unsure: false });
      res.status(502).json({ error: e.message, view: view() });
    } finally { publishing.delete(x.id); }
  });
  app.post('/api/today/:id/done', auth, (req, res) => {
    const x = current(req, res); if (!x) return;
    change(x.id, req.body.posted ? { status: 'posted', postedAt: new Date().toISOString(), unsure: false } : { status: 'skipped' });
    res.json(view());
  });
  // For the daily reminder. No text, no picture, no login: only whether today is done. It also gets the picture ready.
  app.get('/reminder', (req, res) => {
    const x = nextDraft(), m = getMeta(), day = dubaiDate();
    if (x && m.started && !postedToday() && !x.imageUrl && !busy.has(x.id) && m.autoDay !== day) { saveMeta({ ...m, autoDay: day }); makePicture(x.id); }
    res.set('Cache-Control', 'no-store'); res.json({ date: day, postedToday: postedToday(), next: x ? x.day : null });
  });
}
module.exports = { mount, escapeCommentary, findImage, dubaiDate };
