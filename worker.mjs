/**
 * Darkroom — image + video studio
 * A lean Cloudflare rebuild of the idea behind Nick Vasilescu's open-source Parallax.
 *
 * Images: Workers AI (FLUX.2, Lucid Origin, Phoenix — no key needed) and OpenRouter image models.
 * Video:  Runway image_to_video from any library frame (polled by cron + the page).
 * Files:  R2 bucket MEDIA, public at /m/<random-id> so Runway can fetch source frames.
 * Data:   D1 DB (items, firms, settings).
 *
 * Bindings: AI, DB (d1 darkroom-db), MEDIA (r2 darkroom-media)
 * Secrets:  ADMIN_KEY (login), MODEL_API_KEY (Meta Model API: Muse Image 2 + Muse Video 2), OPENROUTER_KEY (optional), RUNWAY_KEY (optional)
 */

const META_BASE = 'https://api.meta.ai/v1';
/* Muse Image 2 at Meta ad sizes (all inside Meta's 262,144-4,608,000 pixel window). */
const META_DIMS = { '1:1': [1080, 1080], '4:5': [1080, 1350], '9:16': [1080, 1920], '16:9': [1920, 1080] };
const MUSE_IMAGE = { id: 'meta:muse-image-2', name: 'Muse Image 2', note: 'Meta · $0.01 an image · edits and combines reference images', refs: 4, cost: 0.01 };

const RUNWAY_BASE = 'https://api.dev.runwayml.com/v1';
const RUNWAY_VERSION = '2024-11-06';

/* Workers AI image models. cost = USD per image at ~1 MP from Cloudflare's published
   per-tile/per-step prices; null where Cloudflare publishes no per-image price. */
const CF_MODELS = [
  { id: 'cf:flux-2-klein-4b', name: 'FLUX.2 klein 4B', note: 'Fastest drafts, may misspell text', run: '@cf/black-forest-labs/flux-2-klein-4b', kind: 'flux2', refs: 4, cost: null },
  { id: 'cf:flux-2-klein-9b', name: 'FLUX.2 klein 9B', note: 'Fast, sharper', run: '@cf/black-forest-labs/flux-2-klein-9b', kind: 'flux2', refs: 4, cost: null },
  { id: 'cf:flux-2-dev', name: 'FLUX.2 dev', note: 'Most realistic', run: '@cf/black-forest-labs/flux-2-dev', kind: 'flux2', refs: 4, cost: null },
  { id: 'cf:lucid-origin', name: 'Lucid Origin', note: 'Best with headline text', run: '@cf/leonardo/lucid-origin', kind: 'json', refs: 0, tile: 0.007, step: 0.000132, steps: 25 },
  { id: 'cf:phoenix', name: 'Phoenix 1.0', note: 'Clean text, graphic', run: '@cf/leonardo/phoenix-1.0', kind: 'binary', refs: 0, tile: 0.00583, step: 0.00011, steps: 25 },
];

const VIDEO_MODELS = {
  'muse-video-2.0': { name: 'Muse Video 2', creditsPerSecond: 8, provider: 'meta', min: 4, max: 30 },
  gen4_turbo: { name: 'Gen-4 Turbo', creditsPerSecond: 5 },
  'gen4.5': { name: 'Gen-4.5', creditsPerSecond: 12 },
};
const VIDEO_RATIO = { '9:16': '720:1280', '1:1': '960:960', '16:9': '1280:720' };

const DIMS = { '1:1': [1024, 1024], '4:5': [896, 1120], '9:16': [768, 1344], '16:9': [1344, 768] };

/* ---------------- helpers ---------------- */
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const bad = (m, s = 400) => json({ ok: false, error: m }, s);
const uid = () => crypto.randomUUID().replace(/-/g, '');
const parse = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function cookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
async function authed(req, env) {
  if (!env.ADMIN_KEY) return false;
  const c = cookie(req, 'dr');
  return !!c && c === (await sha('darkroom:' + env.ADMIN_KEY));
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function dataUrlToBlob(u) {
  const m = String(u).match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return new Blob([b64ToBytes(m[2])], { type: m[1] });
}
function sniffMime(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp';
  return 'image/png';
}
const extFor = (mime) => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/wav': 'wav' }[mime] || 'bin');

async function setting(env, k, fb) {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k = ?1').bind(k).first();
  return r ? r.v : fb;
}
async function spendToday(env) {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(cost_usd),0) AS s FROM items WHERE date(created_at,'-5 hours') = date('now','-5 hours')").first();
  return Number(r.s) || 0;
}
async function checkBudget(env, add) {
  const cap = Number(await setting(env, 'daily_cap', '25'));
  const spent = await spendToday(env);
  if (cap > 0 && spent + (add || 0) > cap) {
    throw new Error('Daily cap reached: $' + spent.toFixed(2) + ' spent of $' + cap.toFixed(2) + '. Raise it in Settings to keep going.');
  }
}

async function saveMedia(env, bytes, mime) {
  const key = uid() + '.' + extFor(mime);
  await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: mime } });
  return key;
}
async function insertItem(env, it) {
  const id = it.id || uid().slice(0, 12);
  await env.DB.prepare(
    `INSERT INTO items (id, kind, status, r2_key, mime, prompt, model, model_name, provider, aspect, width, height, cost_usd, cost_known, parent_id, job_id, error, meta_json, created_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,datetime('now'))`
  ).bind(id, it.kind, it.status || 'ready', it.r2_key || null, it.mime || null, it.prompt || '', it.model || '', it.model_name || '', it.provider || '',
    it.aspect || '', it.width || null, it.height || null, it.cost_usd || 0, it.cost_known ? 1 : 0, it.parent_id || null, it.job_id || null, it.error || null, JSON.stringify(it.meta || {})).run();
  return await env.DB.prepare('SELECT * FROM items WHERE id = ?1').bind(id).first();
}

/* ---------------- model catalog ---------------- */
async function openRouterImageModels() {
  const cache = caches.default;
  const key = new Request('https://darkroom.cache/or-image-models-v1');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let list = [];
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models');
    const j = await r.json();
    list = (j.data || [])
      .filter((m) => ((m.architecture || {}).output_modalities || []).includes('image'))
      .map((m) => ({
        id: 'or:' + m.id,
        name: String(m.name || m.id).replace(/^[^:]+:\s*/, ''),
        note: m.id,
        refs: ((m.architecture || {}).input_modalities || []).includes('image') ? 4 : 0,
        price_image: m.pricing && m.pricing.image ? Number(m.pricing.image) : null,
      }));
  } catch (_) { list = []; }
  await cache.put(key, new Response(JSON.stringify(list), { headers: { 'cache-control': 'max-age=3600', 'content-type': 'application/json' } }));
  return list;
}
async function catalog(env) {
  const cf = CF_MODELS.map((m) => ({ id: m.id, name: m.name, note: m.note, refs: m.refs, group: 'Cloudflare', est: m.tile ? cfCost(m, '1:1') : null, ready: true }));
  const or = (await openRouterImageModels()).map((m) => ({ ...m, group: 'OpenRouter', est: null, ready: !!env.OPENROUTER_KEY }));
  const meta = [{ id: MUSE_IMAGE.id, name: MUSE_IMAGE.name, note: MUSE_IMAGE.note, refs: MUSE_IMAGE.refs, group: 'Meta', est: MUSE_IMAGE.cost, ready: !!env.MODEL_API_KEY }];
  return { image: meta.concat(cf, or), video: Object.entries(VIDEO_MODELS).map(([id, v]) => ({ id, name: v.name, perSecond: v.creditsPerSecond / 100, max: v.max || 10, ready: v.provider === 'meta' ? !!env.MODEL_API_KEY : !!env.RUNWAY_KEY })) };
}
function cfCost(m, aspect) {
  if (!m.tile) return null;
  const [w, h] = DIMS[aspect] || DIMS['1:1'];
  const tiles = Math.ceil(w / 512) * Math.ceil(h / 512);
  return +(tiles * m.tile + m.steps * m.step).toFixed(4);
}

/* ---------------- image generation ---------------- */
async function genCloudflare(env, m, prompt, aspect, refs) {
  const [w, h] = DIMS[aspect] || DIMS['1:1'];
  let b64 = null, bytes = null;
  if (m.kind === 'flux2') {
    const form = new FormData();
    form.append('prompt', prompt);
    form.append('width', String(w));
    form.append('height', String(h));
    (refs || []).slice(0, 4).forEach((u, i) => { const bl = dataUrlToBlob(u); if (bl) form.append('input_image_' + i, bl, 'ref' + i); });
    const fr = new Response(form);
    const out = await env.AI.run(m.run, { multipart: { body: fr.body, contentType: fr.headers.get('content-type') } });
    b64 = out && out.image;
  } else if (m.kind === 'json') {
    const out = await env.AI.run(m.run, { prompt, width: w, height: h, num_steps: m.steps });
    b64 = out && out.image;
  } else {
    const out = await env.AI.run(m.run, { prompt, width: w, height: h, num_steps: m.steps });
    bytes = new Uint8Array(await new Response(out).arrayBuffer());
  }
  if (b64) bytes = b64ToBytes(b64);
  if (!bytes || !bytes.length) throw new Error(m.name + ' returned no image.');
  return { bytes, mime: sniffMime(bytes), cost: cfCost(m, aspect), known: !!m.tile, w, h };
}

async function metaApi(env, path, body) {
  if (!env.MODEL_API_KEY) throw new Error('Meta key is not set. Add MODEL_API_KEY on the darkroom worker.');
  const r = await fetch(META_BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + env.MODEL_API_KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (path.endsWith('/content')) { if (!r.ok) throw new Error('Meta ' + r.status + ' on download'); return r; }
  const t = await r.text();
  const j = parse(t, {});
  if (!r.ok) {
    const e = j.error || {};
    throw new Error('Meta ' + r.status + ': ' + String(e.message || e.code || t).slice(0, 300) + (e.param ? ' (' + e.param + ')' : ''));
  }
  return j;
}
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function genMuseImage(env, prompt, aspect, refs) {
  const [w, h] = META_DIMS[aspect] || META_DIMS['1:1'];
  const body = { model: 'muse-image-2.0', prompt, size: w + 'x' + h, n: 1, output_format: 'png' };
  if (refs && refs.length) body.images = refs.slice(0, 10).map((u) => ({ image_url: u }));
  const j = await metaApi(env, refs && refs.length ? '/images/edits' : '/images/generations', body);
  const b64 = ((j.data || [])[0] || {}).b64_json;
  if (!b64) throw new Error('Muse Image 2 returned no image.');
  const bytes = b64ToBytes(b64);
  return { bytes, mime: sniffMime(bytes), cost: MUSE_IMAGE.cost, known: true, w, h };
}

async function genOpenRouter(env, modelId, prompt, aspect, refs) {
  if (!env.OPENROUTER_KEY) throw new Error('OpenRouter key is not set. Add OPENROUTER_KEY in Settings to use this model.');
  const content = [{ type: 'text', text: prompt }];
  (refs || []).slice(0, 4).forEach((u) => content.push({ type: 'image_url', image_url: { url: u } }));
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.OPENROUTER_KEY, 'content-type': 'application/json', 'x-title': 'Darkroom' },
    body: JSON.stringify({ model: modelId, modalities: ['image', 'text'], image_config: { aspect_ratio: aspect }, usage: { include: true }, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('OpenRouter ' + r.status + ': ' + String((j.error && j.error.message) || 'request failed').slice(0, 300));
  const msg = ((j.choices || [])[0] || {}).message || {};
  const im = (msg.images || [])[0];
  const url = im && ((im.image_url && im.image_url.url) || im.url);
  if (!url || !String(url).startsWith('data:image')) throw new Error('The model sent back no image. ' + String(msg.content || '').slice(0, 200));
  const bl = dataUrlToBlob(url);
  const bytes = new Uint8Array(await bl.arrayBuffer());
  const cost = j.usage && j.usage.cost != null ? Number(j.usage.cost) : null;
  return { bytes, mime: bl.type || sniffMime(bytes), cost, known: cost != null };
}

async function makeImages(env, b) {
  const prompt = String(b.prompt || '').trim();
  if (!prompt) throw new Error('Write a prompt first.');
  const aspect = DIMS[b.aspect] ? b.aspect : '1:1';
  const count = Math.max(1, Math.min(Number(b.count) || 1, 4));
  const refs = Array.isArray(b.refs) ? b.refs.filter((u) => String(u).startsWith('data:image')).slice(0, 4) : [];
  const modelId = String(b.model || 'cf:flux-2-klein-4b');
  const cf = CF_MODELS.find((m) => m.id === modelId);
  const muse = modelId === MUSE_IMAGE.id;
  if (!cf && !muse && !modelId.startsWith('or:')) throw new Error('Unknown model.');
  if (cf && refs.length && !cf.refs) throw new Error(cf.name + ' does not take reference images. Pick FLUX.2, Muse Image 2 or an OpenRouter model.');
  await checkBudget(env, muse ? MUSE_IMAGE.cost * count : cf ? (cfCost(cf, aspect) || 0) * count : 0);

  const runs = Array.from({ length: count }, async () => {
    try {
      const g = muse ? await genMuseImage(env, prompt, aspect, refs) : cf ? await genCloudflare(env, cf, prompt, aspect, refs) : await genOpenRouter(env, modelId.slice(3), prompt, aspect, refs);
      const key = await saveMedia(env, g.bytes, g.mime);
      return await insertItem(env, {
        kind: 'image', r2_key: key, mime: g.mime, prompt, model: modelId, model_name: muse ? MUSE_IMAGE.name : cf ? cf.name : (b.model_name || modelId.slice(3)),
        provider: muse ? 'meta' : cf ? 'cloudflare' : 'openrouter', aspect, width: g.w || null, height: g.h || null, cost_usd: g.cost || 0, cost_known: g.known,
        parent_id: b.parent_id || null, meta: { refs: refs.length },
      });
    } catch (e) {
      return { error: String(e.message || e).slice(0, 400) };
    }
  });
  const res = await Promise.all(runs);
  const items = res.filter((x) => x && x.id);
  const errors = res.filter((x) => x && x.error).map((x) => x.error);
  if (!items.length) throw new Error(errors[0] || 'Nothing came back.');
  return { items, errors };
}

/* ---------------- video ---------------- */
async function runway(env, path, body) {
  const r = await fetch(RUNWAY_BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + env.RUNWAY_KEY, 'x-runway-version': RUNWAY_VERSION, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  const j = parse(t, {});
  if (!r.ok) throw new Error('Runway ' + r.status + ': ' + String(j.error || j.message || t).slice(0, 300));
  return j;
}

async function makeMuseVideo(env, b, src) {
  const v = VIDEO_MODELS['muse-video-2.0'];
  const duration = Math.max(v.min, Math.min(v.max, Math.round(Number(b.duration) || 10)));
  const ratio = VIDEO_RATIO[b.ratio] ? b.ratio : '9:16';
  const cost = (v.creditsPerSecond * duration) / 100;
  await checkBudget(env, cost);
  const obj = await env.MEDIA.get(src.r2_key);
  if (!obj) throw new Error('Source image file is missing.');
  const dataUrl = 'data:' + (src.mime || 'image/png') + ';base64,' + bytesToB64(new Uint8Array(await obj.arrayBuffer()));
  const promptText = String(b.prompt || '').trim().slice(0, 2000);
  const prompt = 'Use @Image1 as the opening frame and keep its people, setting and any text exactly as they are. ' + (promptText || 'Add subtle, natural motion and a slow camera push in.');
  const job = await metaApi(env, '/videos', { model: 'muse-video-2.0', prompt, duration, ratio, reference_images: [{ image_url: dataUrl }] });
  return await insertItem(env, {
    kind: 'video', status: 'rendering', prompt: promptText, model: 'muse-video-2.0', model_name: v.name, provider: 'meta', aspect: ratio,
    cost_usd: cost, cost_known: true, parent_id: src.id, job_id: job.id, meta: { duration },
  });
}

async function makeVideo(env, b, origin) {
  if (b.model === 'muse-video-2.0') {
    const src = await env.DB.prepare("SELECT * FROM items WHERE id = ?1 AND kind = 'image' AND status = 'ready'").bind(String(b.source_id || '')).first();
    if (!src) throw new Error('Pick a source image from the contact sheet first.');
    return await makeMuseVideo(env, b, src);
  }
  if (Number(b.duration) > 10) throw new Error('Runway makes 5 or 10 second clips. Pick Muse Video 2 for longer.');
  if (!env.RUNWAY_KEY) throw new Error('Runway key is not set. Add RUNWAY_KEY in Settings to make video.');
  const src = await env.DB.prepare("SELECT * FROM items WHERE id = ?1 AND kind = 'image' AND status = 'ready'").bind(String(b.source_id || '')).first();
  if (!src) throw new Error('Pick a source image from the contact sheet first.');
  const model = VIDEO_MODELS[b.model] ? b.model : 'gen4_turbo';
  const duration = Number(b.duration) === 10 ? 10 : 5;
  const ratio = VIDEO_RATIO[b.ratio] ? b.ratio : '9:16';
  const cost = (VIDEO_MODELS[model].creditsPerSecond * duration) / 100;
  await checkBudget(env, cost);
  const promptText = String(b.prompt || '').trim().slice(0, 990);
  const task = await runway(env, '/image_to_video', {
    model, promptImage: origin + '/m/' + src.r2_key, promptText: promptText || undefined, ratio: VIDEO_RATIO[ratio], duration,
  });
  return await insertItem(env, {
    kind: 'video', status: 'rendering', prompt: promptText, model, model_name: VIDEO_MODELS[model].name, provider: 'runway', aspect: ratio,
    cost_usd: cost, cost_known: true, parent_id: src.id, job_id: task.id, meta: { duration },
  });
}

async function pollVideos(env) {
  const rows = (await env.DB.prepare("SELECT * FROM items WHERE status = 'rendering' AND provider IN ('runway', 'meta') ORDER BY created_at LIMIT 10").all()).results || [];
  let changed = 0;
  for (const it of rows) {
    try {
      if (it.provider === 'meta') {
        const v = await metaApi(env, '/videos/' + it.job_id);
        if (v.status === 'completed') {
          const r = await metaApi(env, '/videos/' + it.job_id + '/content');
          const key = await saveMedia(env, new Uint8Array(await r.arrayBuffer()), 'video/mp4');
          await env.DB.prepare("UPDATE items SET status = 'ready', r2_key = ?2, mime = 'video/mp4' WHERE id = ?1").bind(it.id, key).run();
          changed++;
        } else if (v.status === 'failed') {
          const e = v.error || {};
          await env.DB.prepare("UPDATE items SET status = 'failed', cost_usd = 0, error = ?2 WHERE id = ?1").bind(it.id, String(e.message || e.code || 'Muse Video 2 could not make this clip.').slice(0, 400)).run();
          changed++;
        }
        continue;
      }
      if (!env.RUNWAY_KEY) continue;
      const t = await runway(env, '/tasks/' + it.job_id);
      if (t.status === 'SUCCEEDED' && (t.output || [])[0]) {
        const v = await fetch(t.output[0]);
        if (!v.ok) throw new Error('download ' + v.status);
        const key = await saveMedia(env, new Uint8Array(await v.arrayBuffer()), 'video/mp4');
        await env.DB.prepare("UPDATE items SET status = 'ready', r2_key = ?2, mime = 'video/mp4' WHERE id = ?1").bind(it.id, key).run();
        changed++;
      } else if (t.status === 'FAILED' || t.status === 'CANCELLED') {
        await env.DB.prepare("UPDATE items SET status = 'failed', cost_usd = 0, error = ?2 WHERE id = ?1").bind(it.id, String(t.failure || t.failureCode || 'Runway could not make this clip.').slice(0, 400)).run();
        changed++;
      }
    } catch (e) {
      const age = Date.now() - Date.parse(it.created_at + 'Z');
      if (age > 30 * 60 * 1000) {
        await env.DB.prepare("UPDATE items SET status = 'failed', cost_usd = 0, error = ?2 WHERE id = ?1").bind(it.id, 'Gave up after 30 minutes: ' + String(e.message).slice(0, 300)).run();
        changed++;
      }
    }
  }
  return changed;
}

/* ---------------- state ---------------- */
async function state(env) {
  const items = (await env.DB.prepare('SELECT * FROM items ORDER BY created_at DESC, rowid DESC LIMIT 300').all()).results || [];
  const firms = (await env.DB.prepare('SELECT * FROM firms ORDER BY name').all()).results || [];
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first();
  return {
    ok: true, items, firms, total: total.n,
    settings: { daily_cap: Number(await setting(env, 'daily_cap', '25')) },
    spend_today: await spendToday(env),
    keys: { cloudflare: true, meta: !!env.MODEL_API_KEY, openrouter: !!env.OPENROUTER_KEY, runway: !!env.RUNWAY_KEY },
  };
}

/* ---------------- voice (Muse Realtime Voice, muse-realtime-voice-1.0) ----------------
   Text in, narrator audio out. Meta's model is speech-to-speech over a WebSocket, so a line is read by
   sending it as a developer instruction and saving the reply audio (24 kHz mono 16-bit PCM) as a WAV.
   Same method as Meta's cookbook make_test_audio.py, with a word-for-word check and retries. $0.02/min. */
const VOICE_MODEL = 'muse-realtime-voice-1.0';
const VOICE_RATE = 24000;
const vWords = (s) => String(s || '').toLowerCase().replace(/\u2019/g, "'").match(/[a-z0-9']+/g) || [];
function pcmToWav(pcm, rate, padSec) {
  const pad = Math.round(rate * padSec) * 2;
  const dataLen = pcm.length + pad * 2;
  const buf = new Uint8Array(44 + dataLen);
  const dv = new DataView(buf.buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + dataLen, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  w(36, 'data'); dv.setUint32(40, dataLen, true);
  buf.set(pcm, 44 + pad);
  return buf;
}
async function sayOnce(env, line, voice, direction) {
  const r = await fetch('https://api.meta.ai/v1/voice/realtime', { headers: { Upgrade: 'websocket' } });
  const ws = r.webSocket;
  if (!ws) throw new Error('Meta voice ' + r.status + ': ' + (await r.text()).slice(0, 200));
  ws.accept();
  const fmt = { type: 'audio/pcm', rate: VOICE_RATE };
  const ev = (type, f) => JSON.stringify({ type, message: Object.assign({ type }, f || {}) });
  const parts = [];
  let transcript = '';
  const t0 = Date.now();
  await new Promise((resolve, reject) => {
    let over = false;
    const finish = (err) => {
      if (over) return; over = true; clearTimeout(timer);
      try { ws.close(1000, 'done'); } catch (e) {}
      err ? reject(err) : resolve();
    };
    const timer = setTimeout(() => finish(new Error('Meta voice timed out')), 90000);
    ws.addEventListener('message', (m) => {
      let f;
      try { f = JSON.parse(typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data)); } catch (e) { return; }
      const msg = f && f.message && typeof f.message === 'object' ? f.message : {};
      const kind = msg.type || (f && f.type) || '';
      if (kind === 'session.created') {
        ws.send(ev('conversation.item.create', { item: { type: 'instruction', role: 'developer', content: [{ type: 'input_text', text: 'Say exactly this, and nothing else: ' + line }] } }));
        ws.send(ev('response.create'));
      } else if (kind === 'response.output_audio.delta') {
        if (msg.delta) parts.push(b64ToBytes(msg.delta));
      } else if (kind === 'response.output_audio_transcript.done') {
        transcript = msg.transcript || '';
      } else if (kind === 'response.done') {
        finish();
      } else if (kind === 'error') {
        finish(new Error('Meta voice: ' + String((msg.error && msg.error.message) || JSON.stringify(msg)).slice(0, 300)));
      }
    });
    ws.addEventListener('close', (c) => finish(parts.length ? null : new Error('Meta voice closed ' + c.code + ' ' + (c.reason || ''))));
    ws.addEventListener('error', () => finish(new Error('Meta voice socket error')));
    ws.send(JSON.stringify({
      model: VOICE_MODEL,
      authorization: { access_token: env.MODEL_API_KEY },
      session: {
        instructions: 'You are the voiceover narrator for a short brand film. When a developer instruction gives you a line, say exactly that line, word for word. Delivery: ' +
          (direction || 'warm, confident and unhurried, like a premium TV spot') + '. Say nothing else: no greeting, no comment and no answer to the line.',
        audio: {
          input: { format: fmt, turn_detection: { create_response: true, vad_settings: { type: 'native_vad', endpointing_delay_ms: 600 } } },
          output: { format: fmt, voice: voice || 'jade' },
        },
      },
    }));
  });
  let n = 0;
  for (const p of parts) n += p.length;
  const pcm = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { pcm.set(p, o); o += p.length; }
  return { pcm, transcript, secs: (Date.now() - t0) / 1000 };
}
async function makeVoice(env, b, origin) {
  if (!env.MODEL_API_KEY) throw new Error('Meta key is not set. Add MODEL_API_KEY on the darkroom worker.');
  const text = String(b.text || '').trim();
  if (!text) throw new Error('Give the line to read.');
  if (text.length > 600) throw new Error('Keep one voice line under 600 characters.');
  const voice = String(b.voice || 'jade').replace(/[^a-z]/g, '');
  const tries = Math.min(Math.max(parseInt(b.tries, 10) || 3, 1), 5);
  let last = null, billed = 0;
  for (let i = 1; i <= tries; i++) {
    const s = await sayOnce(env, text, voice, String(b.direction || '').slice(0, 300));
    billed += s.secs;
    last = s;
    if (s.pcm.length && vWords(s.transcript).join(' ') === vWords(text).join(' ')) break;
  }
  if (!last || !last.pcm.length) throw new Error('Meta voice sent back no audio.');
  const exact = vWords(last.transcript).join(' ') === vWords(text).join(' ');
  const wav = pcmToWav(last.pcm, VOICE_RATE, 0.25);
  const key = await saveMedia(env, wav, 'audio/wav');
  return {
    key, url: origin + '/m/' + key, voice, text, transcript: last.transcript, exact,
    seconds: Math.round((last.pcm.length / 2 / VOICE_RATE) * 100) / 100,
    cost_usd: Math.round((billed / 60) * 0.02 * 10000) / 10000,
  };
}

/* ---------------- router ---------------- */
async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p.startsWith('/m/')) {
    const key = decodeURIComponent(p.slice(3));
    if (!/^[a-f0-9]{32}\.(png|jpg|webp|mp4|wav)$/.test(key)) return new Response('Not found', { status: 404 });
    const obj = await env.MEDIA.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    const h = new Headers({ 'cache-control': 'public, max-age=31536000, immutable' });
    obj.writeHttpMetadata(h);
    if (url.searchParams.get('dl')) h.set('content-disposition', 'attachment; filename="darkroom-' + key + '"');
    return new Response(obj.body, { headers: h });
  }

  if (p === '/login' && req.method === 'POST') {
    const f = await req.formData();
    if (!env.ADMIN_KEY || String(f.get('key') || '') !== env.ADMIN_KEY) {
      return new Response(LOGIN_HTML.replace('<!--ERR-->', '<p class="err">That key did not match.</p>'), { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return new Response(null, { status: 303, headers: { location: url.searchParams.get('motion') === '1' ? '/motion' : '/', 'set-cookie': 'dr=' + (await sha('darkroom:' + env.ADMIN_KEY)) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000' } });
  }
  if (p === '/logout') return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': 'dr=; Path=/; Max-Age=0' } });

  if (!await authed(req,env)) {
    if (p.startsWith('/api/')) return bad('Sign in first.', 401);
    return new Response((p === '/motion' || p === '/motion/') ? LOGIN_HTML.replace('action="/login"', 'action="/login?motion=1"').replace('<title>Darkroom</title>', '<title>StudioVyo | Darkroom</title>') : LOGIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  if (p === '/motion' || p === '/motion/') {
    const asset = await env.MEDIA.get('motion.html');
    if (!asset) return new Response('Editor unavailable', {status:503});
    const body=asset.body;
    return new Response(body,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','x-frame-options':'DENY','x-content-type-options':'nosniff','referrer-policy':'same-origin','x-robots-tag':'noindex, nofollow'}});
  }
  if (p === '/' || p === '/index.html') return new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

  try {
    if (p === '/api/state') return json(await state(env));
    if (p === '/api/models') return json({ ok: true, ...(await catalog(env)) });
    if (p === '/api/image' && req.method === 'POST') return json({ ok: true, ...(await makeImages(env, await req.json())) });
    if (p === '/api/video' && req.method === 'POST') return json({ ok: true, item: await makeVideo(env, await req.json(), url.origin) });
    if (p === '/api/voice' && req.method === 'POST') return json({ ok: true, ...(await makeVoice(env, await req.json(), url.origin)) });
    if (p === '/api/poll') { const n = await pollVideos(env); return json({ ok: true, changed: n }); }
    if (p === '/api/upload' && req.method === 'POST') {
      const mime = (req.headers.get('content-type') || '').split(';')[0];
      if (!/^image\/(png|jpeg|webp)$/.test(mime)) return bad('Upload a PNG, JPG or WebP image.');
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > 15e6) return bad('That file is over 15 MB.');
      const key = await saveMedia(env, bytes, mime);
      const item = await insertItem(env, {
        kind: 'image', r2_key: key, mime, prompt: decodeURIComponent(req.headers.get('x-prompt') || ''),
        model: req.headers.get('x-model') || 'upload', model_name: decodeURIComponent(req.headers.get('x-model-name') || 'Upload'),
        provider: 'local', aspect: req.headers.get('x-aspect') || '', width: Number(req.headers.get('x-width')) || null, height: Number(req.headers.get('x-height')) || null,
        parent_id: req.headers.get('x-parent') || null, cost_known: true,
      });
      return json({ ok: true, item });
    }
    let m = p.match(/^\/api\/item\/([a-z0-9]+)\/delete$/);
    if (m && req.method === 'POST') {
      const it = await env.DB.prepare('SELECT r2_key FROM items WHERE id = ?1').bind(m[1]).first();
      if (it && it.r2_key) await env.MEDIA.delete(it.r2_key);
      await env.DB.prepare('DELETE FROM items WHERE id = ?1').bind(m[1]).run();
      return json({ ok: true });
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const b = await req.json();
      const cap = Math.max(0, Math.min(Number(b.daily_cap) || 0, 5000));
      await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('daily_cap', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(String(cap)).run();
      return json({ ok: true });
    }
    if (p === '/api/firms' && req.method === 'POST') {
      const b = await req.json();
      const name = String(b.name || '').trim().slice(0, 120), disc = String(b.disclaimer || '').trim().slice(0, 1200);
      if (!name || !disc) return bad('Give the firm a name and its disclaimer text.');
      await env.DB.prepare("INSERT INTO firms (name, disclaimer, created_at) VALUES (?1, ?2, datetime('now'))").bind(name, disc).run();
      return json({ ok: true });
    }
    m = p.match(/^\/api\/firms\/(\d+)\/delete$/);
    if (m && req.method === 'POST') { await env.DB.prepare('DELETE FROM firms WHERE id = ?1').bind(Number(m[1])).run(); return json({ ok: true }); }
    return bad('Not found', 404);
  } catch (e) {
    return bad(String(e.message || e).slice(0, 500), 400);
  }
}

export default {
  fetch: (req, env, ctx) => handle(req, env, ctx),
  scheduled: (ev, env, ctx) => ctx.waitUntil(pollVideos(env)),
};

/* ---------------- page templates ---------------- */
const APP_JS = String.raw`(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var S = {
    items: [], firms: [], settings: { daily_cap: 25 }, spend: 0, keys: {}, total: 0,
    models: { image: [], video: [] },
    mode: 'image', filter: 'all', aspect: '4:5', count: 1,
    refs: [], source: null, pick: null, developing: [],
    vratio: '9:16', duration: 5,
    band: { item: null, style: 'dark', place: 'over' }
  };

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n, digits) { if (n == null) return ''; return '$' + Number(n).toFixed(digits == null ? (n < 0.1 && n > 0 ? 3 : 2) : digits); }
  function api(path, body) {
    var opt = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'Server error ' + r.status }; }).then(function (j) {
        if (r.status === 401) { location.reload(); }
        if (!j.ok) throw new Error(j.error || 'Something went wrong.');
        return j;
      });
    });
  }
  function byId(id) { for (var i = 0; i < S.items.length; i++) if (S.items[i].id === id) return S.items[i]; return null; }
  function mediaUrl(it) { return it && it.r2_key ? '/m/' + it.r2_key : ''; }
  function frameNo(it) {
    var idx = S.items.length - S.items.indexOf(it);
    var n = S.total - (S.items.length - idx);
    return '#' + String(Math.max(n, 1)).padStart(4, '0');
  }
  function show(el, on) { el.hidden = !on; }
  function setErr(id, msg) { var el = $(id); el.textContent = msg || ''; show(el, !!msg); }

  /* ---------- load ---------- */
  function load() {
    return api('/api/state').then(function (j) {
      S.items = j.items; S.firms = j.firms; S.settings = j.settings; S.spend = j.spend_today; S.keys = j.keys; S.total = j.total;
      renderAll();
      schedulePoll();
    });
  }
  function loadModels() {
    return api('/api/models').then(function (j) { S.models = j; renderModels(); });
  }

  /* ---------- render ---------- */
  function renderAll() { renderMeter(); renderSheet(); renderRefs(); renderSource(); renderVideoCost(); renderImageCost(); }

  function renderMeter() {
    var cap = Number(S.settings.daily_cap) || 0;
    $('meterNum').textContent = money(S.spend, 2) + (cap ? ' / ' + money(cap, 0) : '');
    var pct = cap ? Math.min(100, (S.spend / cap) * 100) : 0;
    $('meterFill').style.width = pct + '%';
    $('meter').classList.toggle('hot', pct >= 80);
  }

  function chips(el, opts, cur, onPick) {
    el.innerHTML = '';
    opts.forEach(function (o) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = o.label; b.setAttribute('aria-pressed', String(o.value === cur));
      b.onclick = function () { onPick(o.value); };
      el.appendChild(b);
    });
  }

  function renderModels() {
    var sel = $('model'), prev = sel.value || localStorage.getItem('dr_model') || 'cf:flux-2-klein-9b';
    sel.innerHTML = '';
    var groups = {};
    S.models.image.forEach(function (m) { (groups[m.group] = groups[m.group] || []).push(m); });
    Object.keys(groups).forEach(function (g) {
      var og = document.createElement('optgroup');
      og.label = g === 'Cloudflare' ? 'Cloudflare (no key needed)' : g === 'Meta' ? 'Meta' + (S.keys.meta ? '' : ' (needs key)') : g + (S.keys.openrouter ? '' : ' (needs key)');
      groups[g].forEach(function (m) {
        var o = document.createElement('option');
        o.value = m.id; o.textContent = m.name; o.disabled = !m.ready;
        og.appendChild(o);
      });
      sel.appendChild(og);
    });
    if ([].some.call(sel.options, function (o) { return o.value === prev && !o.disabled; })) sel.value = prev;
    renderModelNote();
    var vs = $('vmodel'); vs.innerHTML = '';
    S.models.video.forEach(function (m) {
      var o = document.createElement('option'); o.value = m.id; o.textContent = m.name + ' · ' + money(m.perSecond, 2) + '/sec' + (m.ready ? '' : ' (needs key)'); o.disabled = !m.ready; vs.appendChild(o);
    });
    show($('runwayNote'), !S.keys.runway && !S.keys.meta);
    renderVideoChips();
    renderVideoCost();
  }
  function curModel() { var id = $('model').value; for (var i = 0; i < S.models.image.length; i++) if (S.models.image[i].id === id) return S.models.image[i]; return null; }
  function renderModelNote() {
    var m = curModel(); if (!m) return;
    $('modelNote').textContent = m.note + (m.refs ? ' · takes reference images' : ' · no reference images');
    $('refField').style.opacity = m.refs ? 1 : .45;
    localStorage.setItem('dr_model', m.id);
    renderImageCost();
  }
  function renderImageCost() {
    var m = curModel();
    $('goImageText').textContent = 'Make ' + S.count + ' image' + (S.count > 1 ? 's' : '');
    var c = '';
    if (m && m.est != null) c = '~' + money(m.est * S.count);
    else if (m && m.price_image) c = '~' + money(m.price_image * S.count);
    else if (m && m.group === 'Cloudflare') c = 'pennies';
    $('goImageCost').textContent = c;
  }
  function curVideoMax() { var id = $('vmodel').value, mx = 10; (S.models ? S.models.video : []).forEach(function (x) { if (x.id === id) mx = x.max || 10; }); return mx; }
  function renderVideoCost() {
    var id = $('vmodel').value, m = null;
    S.models.video.forEach(function (x) { if (x.id === id) m = x; });
    $('goVideoCost').textContent = m ? money(m.perSecond * S.duration, 2) : '';
  }

  function thumb(it, onRemove) {
    var d = document.createElement('div'); d.className = 'ref';
    d.innerHTML = '<img alt="" src="' + esc(mediaUrl(it)) + '"><button type="button" aria-label="Remove">×</button>';
    d.querySelector('button').onclick = onRemove;
    return d;
  }
  function renderRefs() {
    var el = $('refs'); el.innerHTML = '';
    S.refs.forEach(function (id) {
      var it = byId(id); if (!it) return;
      el.appendChild(thumb(it, function () { S.refs = S.refs.filter(function (x) { return x !== id; }); renderRefs(); renderSheet(); }));
    });
    if (S.refs.length < 4) {
      var a = document.createElement('button'); a.type = 'button'; a.className = 'linkbtn'; a.textContent = 'From sheet';
      a.onclick = function () { startPick('ref'); }; el.appendChild(a);
      var u = document.createElement('button'); u.type = 'button'; u.className = 'linkbtn'; u.textContent = 'Upload';
      u.onclick = function () { upload('ref'); }; el.appendChild(u);
    }
  }
  function renderSource() {
    var el = $('source'); el.innerHTML = '';
    var it = S.source && byId(S.source);
    if (it) el.appendChild(thumb(it, function () { S.source = null; renderSource(); renderSheet(); }));
    var a = document.createElement('button'); a.type = 'button'; a.className = 'linkbtn'; a.textContent = it ? 'Change' : 'From sheet';
    a.onclick = function () { startPick('source'); }; el.appendChild(a);
    var u = document.createElement('button'); u.type = 'button'; u.className = 'linkbtn'; u.textContent = 'Upload';
    u.onclick = function () { upload('source'); }; el.appendChild(u);
  }

  function renderSheet() {
    var grid = $('grid'); grid.innerHTML = '';
    var list = S.items.filter(function (it) { return S.filter === 'all' || it.kind === S.filter; });
    if (S.pick) list = list.filter(function (it) { return it.kind === 'image' && it.status === 'ready'; });
    S.developing.forEach(function (d) {
      var f = document.createElement('div'); f.className = 'frame developing';
      f.innerHTML = '<div class="pic" style="aspect-ratio:' + d.aspect.replace(':', '/') + '"><span>Developing</span></div><div class="edge"><span>' + esc(d.model) + '</span><span></span></div>';
      grid.appendChild(f);
    });
    list.forEach(function (it) {
      var f = document.createElement('button'); f.type = 'button';
      var picked = (S.pick === 'ref' && S.refs.indexOf(it.id) >= 0) || (S.pick === 'source' && S.source === it.id);
      f.className = 'frame' + (it.status === 'rendering' ? ' developing' : '') + (it.status === 'failed' ? ' failed' : '') + (picked ? ' picked' : '');
      var ar = it.aspect && /^\d+:\d+$/.test(it.aspect) ? it.aspect.replace(':', '/') : (it.width && it.height ? it.width + '/' + it.height : '4/5');
      var inner;
      if (it.status === 'rendering') inner = '<span>Developing video</span>';
      else if (it.status === 'failed') inner = '<span>' + esc(it.error || 'Failed') + '</span>';
      else if (it.kind === 'video') inner = '<video src="' + esc(mediaUrl(it)) + '#t=0.5" muted playsinline preload="metadata"></video><span class="tag">VIDEO</span>';
      else inner = '<img loading="lazy" alt="' + esc(it.prompt).slice(0, 120) + '" src="' + esc(mediaUrl(it)) + '">';
      var cost = it.cost_known ? (it.cost_usd ? money(it.cost_usd) : 'free') : 'CF billed';
      f.innerHTML = '<div class="pic" style="aspect-ratio:' + ar + '">' + inner + '</div>' +
        '<div class="edge"><span><span class="no">' + frameNo(it) + '</span> ' + esc(it.model_name) + '</span><span>' + cost + '</span></div>';
      f.onclick = function () { onFrame(it); };
      if (it.kind === 'video' && it.status === 'ready') {
        var v = f.querySelector('video');
        f.onmouseenter = function () { v.play().catch(function () {}); };
        f.onmouseleave = function () { v.pause(); };
      }
      grid.appendChild(f);
    });
    show($('empty'), !list.length && !S.developing.length);
    $('count').textContent = S.total ? S.total + ' frames' : '';
    chips($('filters'), [{ label: 'All', value: 'all' }, { label: 'Images', value: 'image' }, { label: 'Video', value: 'video' }], S.filter, function (v) { S.filter = v; renderSheet(); });
  }

  /* ---------- picking ---------- */
  function startPick(kind) {
    S.pick = kind;
    $('pickText').textContent = kind === 'ref' ? 'Tap up to 4 images to use as references' : 'Tap the image to animate';
    show($('pickbar'), true);
    renderSheet();
    if (window.innerWidth < 860) $('pickbar').scrollIntoView({ behavior: 'smooth' });
  }
  function endPick() { S.pick = null; show($('pickbar'), false); renderSheet(); renderRefs(); renderSource(); if (window.innerWidth < 860) $('composer').scrollIntoView({ behavior: 'smooth' }); }
  $('pickDone').onclick = endPick;

  function onFrame(it) {
    if (S.pick === 'ref') {
      var i = S.refs.indexOf(it.id);
      if (i >= 0) S.refs.splice(i, 1); else if (S.refs.length < 4) S.refs.push(it.id);
      renderSheet(); renderRefs();
      if (S.refs.length >= 4) endPick();
      return;
    }
    if (S.pick === 'source') { S.source = it.id; endPick(); return; }
    openDetail(it);
  }

  /* ---------- upload ---------- */
  var uploadFor = null;
  function upload(kind) { uploadFor = kind; $('file').value = ''; $('file').click(); }
  $('file').onchange = function () {
    var f = this.files[0]; if (!f) return;
    sendFile(f, { model: 'upload', modelName: 'Upload', prompt: f.name }).then(function (it) {
      if (uploadFor === 'ref' && S.refs.length < 4) S.refs.push(it.id);
      if (uploadFor === 'source') S.source = it.id;
      renderAll();
    }).catch(function (e) { setErr(uploadFor === 'source' ? 'vidErr' : 'imgErr', e.message); });
  };
  function sendFile(blob, meta) {
    return dims(blob).then(function (d) {
      return fetch('/api/upload', {
        method: 'POST', body: blob,
        headers: { 'content-type': blob.type, 'x-model': meta.model, 'x-model-name': encodeURIComponent(meta.modelName), 'x-prompt': encodeURIComponent(meta.prompt || ''), 'x-parent': meta.parent || '', 'x-width': d.w, 'x-height': d.h, 'x-aspect': meta.aspect || '' }
      }).then(function (r) { return r.json(); }).then(function (j) {
        if (!j.ok) throw new Error(j.error);
        S.items.unshift(j.item); S.total++;
        return j.item;
      });
    });
  }
  function dims(blob) {
    return new Promise(function (res) {
      var img = new Image(); img.onload = function () { res({ w: img.naturalWidth, h: img.naturalHeight }); URL.revokeObjectURL(img.src); };
      img.onerror = function () { res({ w: '', h: '' }); }; img.src = URL.createObjectURL(blob);
    });
  }
  function loadImg(src) {
    return new Promise(function (res, rej) { var i = new Image(); i.onload = function () { res(i); }; i.onerror = function () { rej(new Error('Could not load image')); }; i.src = src; });
  }
  function refDataUrl(it) {
    return loadImg(mediaUrl(it)).then(function (img) {
      var max = 1024, s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      var c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.9);
    });
  }

  /* ---------- make ---------- */
  $('goImage').onclick = function () {
    var m = curModel(), prompt = $('prompt').value.trim();
    setErr('imgErr', '');
    if (!prompt) { setErr('imgErr', 'Write a prompt first.'); $('prompt').focus(); return; }
    if (!m) return;
    var useRefs = m.refs ? S.refs.map(byId).filter(Boolean) : [];
    var btn = this; btn.disabled = true;
    var dev = []; for (var i = 0; i < S.count; i++) dev.push({ aspect: S.aspect, model: m.name });
    S.developing = dev.concat(S.developing); renderSheet();
    if (window.innerWidth < 860) $('grid').scrollIntoView({ behavior: 'smooth' });
    Promise.all(useRefs.map(refDataUrl)).then(function (refs) {
      return api('/api/image', { prompt: prompt, model: m.id, model_name: m.name, aspect: S.aspect, count: S.count, refs: refs });
    }).then(function (j) {
      j.items.slice().reverse().forEach(function (it) { S.items.unshift(it); S.total++; });
      if (j.errors && j.errors.length) setErr('imgErr', j.items.length + ' made, ' + j.errors.length + ' failed: ' + j.errors[0]);
    }).catch(function (e) { setErr('imgErr', e.message); })
      .then(function () {
        S.developing = S.developing.slice(dev.length); btn.disabled = false;
        return api('/api/state').then(function (j) { S.spend = j.spend_today; S.total = j.total; renderMeter(); });
      }).then(renderSheet, renderSheet);
  };

  $('goVideo').onclick = function () {
    setErr('vidErr', '');
    if (!S.source) { setErr('vidErr', 'Pick a source frame first.'); return; }
    var btn = this; btn.disabled = true;
    api('/api/video', { source_id: S.source, prompt: $('vprompt').value, model: $('vmodel').value, duration: S.duration, ratio: S.vratio })
      .then(function (j) { S.items.unshift(j.item); S.total++; S.spend += j.item.cost_usd || 0; renderAll(); schedulePoll(); })
      .catch(function (e) { setErr('vidErr', e.message); })
      .then(function () { btn.disabled = false; });
  };

  var pollTimer = null;
  function schedulePoll() {
    clearTimeout(pollTimer);
    var waiting = S.items.some(function (it) { return it.status === 'rendering'; });
    if (!waiting) return;
    pollTimer = setTimeout(function () {
      api('/api/poll').then(function () { return load(); }).catch(function () { schedulePoll(); });
    }, 8000);
  }

  /* ---------- detail ---------- */
  function openDetail(it) {
    var view = it.kind === 'video' && it.status === 'ready'
      ? '<video src="' + esc(mediaUrl(it)) + '" controls autoplay loop playsinline></video>'
      : it.status === 'ready' ? '<img alt="" src="' + esc(mediaUrl(it)) + '">' : '<span class="label">' + esc(it.status === 'failed' ? (it.error || 'Failed') : 'Developing…') + '</span>';
    var parent = it.parent_id ? byId(it.parent_id) : null;
    var cost = it.cost_known ? (it.cost_usd ? money(it.cost_usd) : 'free') : 'Billed by Cloudflare';
    var acts = [];
    if (it.status === 'ready') acts.push('<a class="primary" href="' + esc(mediaUrl(it)) + '?dl=1" download>Download</a>');
    if (it.kind === 'image' && it.status === 'ready') {
      acts.push('<button data-a="animate">Animate</button>');
      acts.push('<button data-a="band">Add disclaimer</button>');
      acts.push('<button data-a="ref">Use as reference</button>');
    }
    if (it.prompt && it.provider !== 'local') acts.push('<button data-a="again">Run again</button>');
    acts.push('<button class="danger" data-a="delete">Delete</button>');
    $('detailBody').innerHTML =
      '<div class="view">' + view + '</div>' +
      '<div class="side"><span class="label">' + frameNo(it) + ' · ' + esc(it.kind) + '</span><h2>' + esc(it.model_name || it.model) + '</h2>' +
      (it.prompt ? '<div class="prompt">' + esc(it.prompt) + '</div>' : '') +
      '<div class="facts"><span>Cost</span><b>' + cost + '</b><span>Shape</span><b>' + esc(it.aspect || (it.width ? it.width + '×' + it.height : '—')) + '</b><span>Made</span><b>' + esc(new Date(it.created_at + 'Z').toLocaleString()) + '</b>' +
      (parent ? '<span>From</span><b>' + frameNo(parent) + ' ' + esc(parent.model_name) + '</b>' : '') + '</div>' +
      '<div class="actions">' + acts.join('') + '</div></div>';
    $('detailBody').querySelectorAll('[data-a]').forEach(function (b) { b.onclick = function () { action(b.getAttribute('data-a'), it); }; });
    $('detail').showModal();
  }
  function action(a, it) {
    if (a === 'animate') { $('detail').close(); setMode('video'); S.source = it.id; renderSource(); $('composer').scrollIntoView({ behavior: 'smooth' }); }
    if (a === 'ref') { $('detail').close(); setMode('image'); if (S.refs.indexOf(it.id) < 0 && S.refs.length < 4) S.refs.push(it.id); renderRefs(); $('composer').scrollIntoView({ behavior: 'smooth' }); }
    if (a === 'again') {
      $('detail').close();
      if (it.kind === 'video') { setMode('video'); S.source = it.parent_id; $('vprompt').value = it.prompt; renderSource(); }
      else { setMode('image'); $('prompt').value = it.prompt; if ([].some.call($('model').options, function (o) { return o.value === it.model; })) $('model').value = it.model; if (it.aspect) { S.aspect = it.aspect; renderAspects(); } renderModelNote(); }
      $('composer').scrollIntoView({ behavior: 'smooth' });
    }
    if (a === 'delete') {
      if (!confirm('Delete this frame for good?')) return;
      api('/api/item/' + it.id + '/delete', {}).then(function () {
        S.items = S.items.filter(function (x) { return x.id !== it.id; }); S.total--;
        S.refs = S.refs.filter(function (x) { return x !== it.id; }); if (S.source === it.id) S.source = null;
        $('detail').close(); renderAll();
      });
    }
    if (a === 'band') { $('detail').close(); openBand(it); }
  }

  /* ---------- disclaimer band ---------- */
  var bandImg = null;
  function openBand(it) {
    S.band.item = it; setErr('bandErr', '');
    var sel = $('bandFirm'); sel.innerHTML = '<option value="">Type it below</option>';
    S.firms.forEach(function (f) { var o = document.createElement('option'); o.value = f.id; o.textContent = f.name; sel.appendChild(o); });
    var last = localStorage.getItem('dr_firm');
    if (last && S.firms.some(function (f) { return String(f.id) === last; })) { sel.value = last; fillFirm(); }
    loadImg(mediaUrl(it)).then(function (img) { bandImg = img; drawBand(); $('band').showModal(); });
  }
  function fillFirm() {
    var id = $('bandFirm').value; localStorage.setItem('dr_firm', id);
    S.firms.forEach(function (f) { if (String(f.id) === id) $('bandText').value = f.disclaimer; });
    drawBand();
  }
  $('bandFirm').onchange = fillFirm;
  $('bandText').oninput = drawBand; $('bandSize').oninput = drawBand;
  function renderBandChips() {
    chips($('bandStyle'), [{ label: 'Dark', value: 'dark' }, { label: 'Light', value: 'light' }], S.band.style, function (v) { S.band.style = v; renderBandChips(); drawBand(); });
    chips($('bandPlace'), [{ label: 'Over the bottom', value: 'over' }, { label: 'Below (adds height)', value: 'below' }], S.band.place, function (v) { S.band.place = v; renderBandChips(); drawBand(); });
  }
  function wrap(ctx, text, maxW) {
    var out = [];
    String(text).split(/\n/).forEach(function (para) {
      var words = para.split(/\s+/).filter(Boolean), line = '';
      words.forEach(function (w) {
        var t = line ? line + ' ' + w : w;
        if (ctx.measureText(t).width > maxW && line) { out.push(line); line = w; } else line = t;
      });
      if (line) out.push(line);
    });
    return out;
  }
  function drawBand() {
    if (!bandImg) return;
    var c = $('bandCanvas'), ctx = c.getContext('2d');
    var w = bandImg.naturalWidth, h = bandImg.naturalHeight, text = $('bandText').value.trim();
    var fs = Math.max(11, Math.round(w * Number($('bandSize').value) / 1000)), pad = Math.round(fs * 0.9), lh = Math.round(fs * 1.3);
    ctx.font = '500 ' + fs + 'px "Inter Tight", Arial, sans-serif';
    var lines = text ? wrap(ctx, text, w - pad * 2) : [];
    var bandH = lines.length ? lines.length * lh + pad * 2 - (lh - fs) : 0;
    c.width = w; c.height = S.band.place === 'below' ? h + bandH : h;
    ctx.drawImage(bandImg, 0, 0, w, h);
    if (!bandH) return;
    var y0 = S.band.place === 'below' ? h : h - bandH;
    ctx.fillStyle = S.band.style === 'dark' ? 'rgba(0,0,0,0.86)' : 'rgba(255,255,255,0.92)';
    if (S.band.place === 'below') ctx.fillStyle = S.band.style === 'dark' ? '#000' : '#fff';
    ctx.fillRect(0, y0, w, bandH);
    ctx.fillStyle = S.band.style === 'dark' ? '#fff' : '#111';
    ctx.font = '500 ' + fs + 'px "Inter Tight", Arial, sans-serif';
    ctx.textBaseline = 'top'; ctx.textAlign = 'center';
    lines.forEach(function (ln, i) { ctx.fillText(ln, w / 2, y0 + pad + i * lh); });
  }
  $('bandSave').onclick = function () {
    var it = S.band.item, btn = this;
    if (!$('bandText').value.trim()) { setErr('bandErr', 'Add the disclaimer text first.'); return; }
    btn.disabled = true;
    $('bandCanvas').toBlob(function (blob) {
      var firm = $('bandFirm').selectedOptions[0];
      sendFile(blob, { model: 'disclaimer', modelName: 'Disclaimer band' + (firm && firm.value ? ' · ' + firm.textContent : ''), prompt: it.prompt, parent: it.id, aspect: S.band.place === 'over' ? it.aspect : '' })
        .then(function (n) { $('band').close(); renderSheet(); openDetail(n); })
        .catch(function (e) { setErr('bandErr', e.message); })
        .then(function () { btn.disabled = false; });
    }, 'image/png');
  };

  /* ---------- settings ---------- */
  $('openSettings').onclick = function () { renderSettings(); $('settings').showModal(); };
  function renderSettings() {
    $('cap').value = S.settings.daily_cap;
    var el = $('firms'); el.innerHTML = '';
    S.firms.forEach(function (f) {
      var d = document.createElement('div'); d.className = 'firm';
      d.innerHTML = '<div><b>' + esc(f.name) + '</b>' + esc(f.disclaimer) + '</div><button class="iconbtn">Remove</button>';
      d.querySelector('button').onclick = function () { api('/api/firms/' + f.id + '/delete', {}).then(load).then(renderSettings); };
      el.appendChild(d);
    });
    var k = S.keys;
    $('keys').innerHTML = '<span>Cloudflare</span><b class="ok">Ready</b><span>OpenRouter</span><b class="' + (k.openrouter ? 'ok' : 'no') + '">' + (k.openrouter ? 'Ready' : 'Not added') + '</b><span>Runway</span><b class="' + (k.runway ? 'ok' : 'no') + '">' + (k.runway ? 'Ready' : 'Not added') + '</b>';
  }
  $('saveCap').onclick = function () { api('/api/settings', { daily_cap: $('cap').value }).then(load).then(renderSettings); };
  $('addFirm').onclick = function () {
    api('/api/firms', { name: $('firmName').value, disclaimer: $('firmDisc').value })
      .then(function () { $('firmName').value = ''; $('firmDisc').value = ''; return load(); }).then(renderSettings)
      .catch(function (e) { alert(e.message); });
  };

  /* ---------- controls ---------- */
  function setMode(m) {
    S.mode = m;
    $('modeImage').setAttribute('aria-pressed', String(m === 'image'));
    $('modeVideo').setAttribute('aria-pressed', String(m === 'video'));
    $('imagePane').style.display = m === 'image' ? 'flex' : 'none';
    $('videoPane').style.display = m === 'video' ? 'flex' : 'none';
  }
  $('modeImage').onclick = function () { setMode('image'); };
  $('modeVideo').onclick = function () { setMode('video'); };
  $('model').onchange = renderModelNote;
  $('vmodel').onchange = function () { if (S.duration > curVideoMax()) S.duration = 10; renderVideoChips(); renderVideoCost(); };
  function renderAspects() {
    chips($('aspects'), [{ label: '4:5 feed', value: '4:5' }, { label: '1:1', value: '1:1' }, { label: '9:16 story', value: '9:16' }, { label: '16:9', value: '16:9' }], S.aspect, function (v) { S.aspect = v; renderAspects(); });
  }
  function renderCounts() {
    chips($('counts'), [1, 2, 3, 4].map(function (n) { return { label: String(n), value: n }; }), S.count, function (v) { S.count = v; renderCounts(); renderImageCost(); });
  }
  function renderVideoChips() {
    chips($('vratios'), [{ label: '9:16 story', value: '9:16' }, { label: '1:1', value: '1:1' }, { label: '16:9', value: '16:9' }], S.vratio, function (v) { S.vratio = v; renderVideoChips(); });
    var lens = [5, 10, 15, 20, 30].filter(function (n) { return n <= curVideoMax(); });
    chips($('durations'), lens.map(function (n) { return { label: n + ' sec', value: n }; }), S.duration, function (v) { S.duration = v; renderVideoChips(); renderVideoCost(); });
  }
  document.querySelectorAll('[data-close]').forEach(function (b) { b.onclick = function () { b.closest('dialog').close(); }; });
  document.querySelectorAll('dialog').forEach(function (d) {
    d.addEventListener('click', function (e) { if (e.target === d) d.close(); });
    d.addEventListener('close', function () { var v = d.querySelector('video'); if (v) v.pause(); });
  });
  $('prompt').addEventListener('keydown', function (e) { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') $('goImage').click(); });

  renderAspects(); renderCounts(); renderVideoChips(); renderBandChips(); renderSource(); renderRefs();
  load().then(loadModels).catch(function (e) { setErr('imgErr', e.message); });
})();
`;

const PAGE_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Darkroom</title>
<meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{
  --ink:#141311; --ink-2:#1b1916; --ink-3:#24211d; --line:#2f2b26;
  --paper:#ece6da; --mute:#8c8578; --faint:#5d574e;
  --safe:#e0452b; --safe-dim:#5a2117;
  --sans:"Inter Tight",system-ui,sans-serif; --mono:"IBM Plex Mono",ui-monospace,monospace;
  --s1:4px; --s2:8px; --s3:12px; --s4:16px; --s5:24px; --s6:32px;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;background:var(--ink);color:var(--paper);font:400 15px/1.45 var(--sans);-webkit-font-smoothing:antialiased}
button,input,select,textarea{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--safe);outline-offset:2px}
.label{font:500 11px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--mute)}
.mono{font-family:var(--mono)}

/* top bar */
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:var(--s4);padding:var(--s3) var(--s5);background:var(--ink);border-bottom:1px solid var(--line)}
.mark{display:flex;align-items:center;gap:10px;font:600 17px/1 var(--sans);letter-spacing:-.01em}
.bulb{width:10px;height:10px;border-radius:50%;background:var(--safe);box-shadow:0 0 12px 2px rgba(224,69,43,.55)}
.meter{margin-left:auto;display:flex;align-items:center;gap:var(--s3)}
.meter .bar{width:120px;height:4px;background:var(--ink-3);overflow:hidden}
.meter .fill{height:100%;background:var(--paper);width:0}
.meter.hot .fill{background:var(--safe)}
.meter .num{font:500 12px/1 var(--mono);color:var(--paper)}
.iconbtn{background:none;border:1px solid var(--line);padding:7px 12px;border-radius:2px;cursor:pointer;color:var(--mute);font:500 11px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase}
.iconbtn:hover{color:var(--paper);border-color:var(--mute)}

/* layout */
main{display:grid;grid-template-columns:380px 1fr;min-height:calc(100vh - 53px)}
aside{border-right:1px solid var(--line);padding:var(--s5);display:flex;flex-direction:column;gap:var(--s5);position:sticky;top:53px;align-self:start;max-height:calc(100vh - 53px);overflow:auto}
section.sheet{padding:var(--s5) var(--s5) 80px;min-width:0}

/* composer */
.seg{display:grid;grid-template-columns:1fr 1fr;border:1px solid var(--line);border-radius:2px}
.seg button{background:none;border:0;padding:10px;cursor:pointer;color:var(--mute);font-weight:500}
.seg button[aria-pressed=true]{background:var(--paper);color:var(--ink)}
.field{display:flex;flex-direction:column;gap:var(--s2)}
textarea{width:100%;min-height:120px;resize:vertical;background:var(--ink-2);border:1px solid var(--line);border-radius:2px;padding:var(--s3);line-height:1.5}
textarea:focus,select:focus,input:focus{border-color:var(--mute);outline:none}
select,input[type=number],input[type=text]{width:100%;background:var(--ink-2);border:1px solid var(--line);border-radius:2px;padding:10px var(--s3)}
.hint{font-size:13px;color:var(--mute)}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chips button{background:none;border:1px solid var(--line);border-radius:2px;padding:6px 10px;cursor:pointer;color:var(--mute);font:500 12px/1 var(--mono)}
.chips button[aria-pressed=true]{border-color:var(--paper);color:var(--paper)}
.refs{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.ref{position:relative;width:56px;height:56px;background:var(--ink-3)}
.ref img{width:100%;height:100%;object-fit:cover;display:block}
.ref button{position:absolute;top:-6px;right:-6px;width:20px;height:20px;border-radius:50%;border:0;background:var(--paper);color:var(--ink);cursor:pointer;font:600 12px/20px var(--sans);padding:0}
.linkbtn{background:none;border:1px dashed var(--line);border-radius:2px;padding:0 10px;height:56px;cursor:pointer;color:var(--mute);font-size:13px}
.linkbtn:hover{color:var(--paper);border-color:var(--mute)}
.go{background:var(--safe);color:#fff;border:0;border-radius:2px;padding:14px;font-weight:600;font-size:15px;cursor:pointer;display:flex;justify-content:space-between;align-items:center}
.go:disabled{opacity:.5;cursor:wait}
.go .cost{font:500 12px/1 var(--mono);opacity:.85}
.err{color:#ff8a73;font-size:13px;margin:0}
.keynote{font-size:13px;color:var(--mute);border-left:2px solid var(--safe-dim);padding-left:var(--s3)}

/* contact sheet — the signature */
.sheethead{display:flex;align-items:baseline;gap:var(--s4);margin-bottom:var(--s4)}
.sheethead h1{font:600 28px/1.1 var(--sans);letter-spacing:-.02em;margin:0}
.filters{margin-left:auto}
.strip{background:var(--ink-2);border:1px solid var(--line);padding:22px var(--s3);position:relative}
.strip::before,.strip::after{content:"";position:absolute;left:0;right:0;height:10px;
  background:repeating-linear-gradient(90deg,transparent 0 10px,#0a0908 10px 20px,transparent 20px 28px);background-clip:content-box;padding:0 8px}
.strip::before{top:6px}.strip::after{bottom:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:var(--s4) var(--s3)}
.frame{cursor:pointer;background:none;border:0;padding:0;text-align:left;display:flex;flex-direction:column;gap:6px}
.frame .pic{background:#0c0b0a;aspect-ratio:4/5;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative;border:1px solid #000}
.frame .pic img,.frame .pic video{width:100%;height:100%;object-fit:contain;display:block}
.frame:hover .pic{border-color:var(--mute)}
.frame.picked .pic{outline:2px solid var(--safe);outline-offset:2px}
.edge{display:flex;justify-content:space-between;gap:var(--s2);font:500 11px/1.2 var(--mono);color:var(--mute);letter-spacing:.04em}
.edge .no{color:var(--safe)}
.tag{position:absolute;top:6px;left:6px;font:500 10px/1 var(--mono);letter-spacing:.08em;background:rgba(0,0,0,.6);padding:4px 6px;color:var(--paper)}
.developing .pic{background:radial-gradient(circle at 50% 50%,rgba(224,69,43,.18),#0c0b0a 70%)}
.developing .pic span{font:500 11px/1 var(--mono);letter-spacing:.08em;color:var(--safe);text-transform:uppercase}
@media (prefers-reduced-motion:no-preference){.developing .pic{animation:safelight 2.4s ease-in-out infinite}}
@keyframes safelight{50%{background:radial-gradient(circle at 50% 50%,rgba(224,69,43,.34),#0c0b0a 75%)}}
.failed .pic span{font:500 11px/1.4 var(--mono);color:#ff8a73;padding:var(--s3);text-align:center}
.empty{padding:64px var(--s5);text-align:center;color:var(--mute)}
.empty strong{display:block;color:var(--paper);font-size:20px;margin-bottom:var(--s2)}
.pickbar{position:sticky;top:53px;z-index:4;background:var(--safe);color:#fff;padding:10px var(--s4);display:flex;align-items:center;gap:var(--s3);margin:0 0 var(--s4);font-weight:500}
.pickbar button{margin-left:auto;background:#fff;color:var(--ink);border:0;border-radius:2px;padding:6px 12px;font-weight:600;cursor:pointer}

/* dialogs */
dialog{background:var(--ink-2);color:var(--paper);border:1px solid var(--line);border-radius:2px;padding:0;max-width:min(960px,94vw);width:100%}
dialog::backdrop{background:rgba(8,7,6,.82)}
.dlg{display:grid;grid-template-columns:1.4fr 1fr;min-height:420px}
.dlg .view{background:#0c0b0a;display:flex;align-items:center;justify-content:center;padding:var(--s4)}
.dlg .view img,.dlg .view video{max-width:100%;max-height:72vh;display:block}
.dlg .side{padding:var(--s5);display:flex;flex-direction:column;gap:var(--s4)}
.dlg h2{margin:0;font:600 20px/1.2 var(--sans)}
.prompt{font-size:14px;line-height:1.5;white-space:pre-wrap;max-height:180px;overflow:auto;color:var(--paper)}
.facts{display:grid;grid-template-columns:auto 1fr;gap:6px var(--s4);font:400 12px/1.4 var(--mono);color:var(--mute)}
.facts b{font-weight:500;color:var(--paper)}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:var(--s2);margin-top:auto}
.actions button,.actions a{background:none;border:1px solid var(--line);border-radius:2px;padding:10px;cursor:pointer;color:var(--paper);text-align:center;text-decoration:none;font-size:14px}
.actions button:hover,.actions a:hover{border-color:var(--mute)}
.actions .primary{background:var(--paper);color:var(--ink);border-color:var(--paper);font-weight:600}
.actions .danger{color:#ff8a73}
.x{position:absolute;top:10px;right:10px;background:rgba(0,0,0,.5);border:0;color:var(--paper);width:32px;height:32px;border-radius:50%;cursor:pointer;font-size:18px}
.pane{padding:var(--s5);display:flex;flex-direction:column;gap:var(--s5)}
.pane h2{margin:0;font:600 20px/1.2 var(--sans)}
.row{display:flex;gap:var(--s2);align-items:center}
.firm{display:flex;gap:var(--s3);align-items:flex-start;padding:var(--s3) 0;border-top:1px solid var(--line)}
.firm div{flex:1;font-size:13px;color:var(--mute)}
.firm b{display:block;color:var(--paper);font-size:14px;margin-bottom:2px}
.ok{color:var(--paper)} .no{color:var(--mute)}
canvas.preview{max-width:100%;max-height:60vh;display:block;margin:0 auto}
input[type=range]{width:100%;accent-color:var(--safe)}
#band .pane{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);column-gap:var(--s5);row-gap:var(--s4);align-items:start}
#band .pane>*{grid-column:2}
#band .pane>canvas{grid-column:1;grid-row:1/span 9}

@media (max-width:860px){
  header{padding:var(--s3) var(--s4)}
  .meter .bar,.meter .label,#count{display:none}
  .meter .num{white-space:nowrap}
  #band .pane{display:flex}
  main{grid-template-columns:1fr}
  aside{position:static;max-height:none;border-right:0;border-bottom:1px solid var(--line);padding:var(--s4)}
  section.sheet{padding:var(--s4) var(--s3) 60px}
  .grid{grid-template-columns:repeat(2,1fr);gap:var(--s3) var(--s2)}
  .sheethead h1{font-size:22px}
  .dlg{grid-template-columns:1fr}
  .dlg .view img,.dlg .view video{max-height:50vh}
}
</style>
</head>
<body>
<header>
  <div class="mark"><span class="bulb" aria-hidden="true"></span>Darkroom</div>
  <div class="meter" id="meter" title="Spend today (Eastern time)">
    <span class="label">Today</span><div class="bar"><div class="fill" id="meterFill"></div></div><span class="num" id="meterNum">$0.00</span>
  </div>
  <a href="/motion" class="iconbtn" style="text-decoration:none;flex-shrink:0">StudioVyo</a>
  <button class="iconbtn" id="openSettings">Settings</button>
</header>

<main>
  <aside id="composer">
    <div class="seg" role="group" aria-label="What to make">
      <button id="modeImage" aria-pressed="true">Image</button>
      <button id="modeVideo" aria-pressed="false">Video</button>
    </div>

    <div id="imagePane" style="display:flex;flex-direction:column;gap:24px">
      <div class="field">
        <label class="label" for="prompt">Prompt</label>
        <textarea id="prompt" placeholder="Worried mother at a kitchen table at night, phone in hand, warm window light. Big headline at top: “Is your teen hooked on social media?”"></textarea>
      </div>
      <div class="field">
        <label class="label" for="model">Model</label>
        <select id="model"></select>
        <span class="hint" id="modelNote"></span>
      </div>
      <div class="field">
        <span class="label">Shape</span>
        <div class="chips" id="aspects"></div>
      </div>
      <div class="field">
        <span class="label">How many</span>
        <div class="chips" id="counts"></div>
      </div>
      <div class="field" id="refField">
        <span class="label">Reference images <span style="text-transform:none;letter-spacing:0">(optional, up to 4)</span></span>
        <div class="refs" id="refs"></div>
      </div>
      <p class="err" id="imgErr" hidden></p>
      <button class="go" id="goImage"><span id="goImageText">Make 1 image</span><span class="cost" id="goImageCost"></span></button>
    </div>

    <div id="videoPane" style="display:none;flex-direction:column;gap:24px">
      <div class="field">
        <span class="label">Source frame</span>
        <div class="refs" id="source"></div>
        <span class="hint">Video starts from an image. Pick one from the contact sheet or upload one.</span>
      </div>
      <div class="field">
        <label class="label" for="vprompt">Motion</label>
        <textarea id="vprompt" style="min-height:90px" placeholder="Slow push in. She looks up from the phone toward camera. Soft light flicker."></textarea>
      </div>
      <div class="field">
        <label class="label" for="vmodel">Model</label>
        <select id="vmodel"></select>
      </div>
      <div class="field">
        <span class="label">Shape</span>
        <div class="chips" id="vratios"></div>
      </div>
      <div class="field">
        <span class="label">Length</span>
        <div class="chips" id="durations"></div>
      </div>
      <p class="keynote" id="runwayNote" hidden>Video needs your Runway key on this tool. Open Settings to see how to add it.</p>
      <p class="err" id="vidErr" hidden></p>
      <button class="go" id="goVideo"><span>Animate</span><span class="cost" id="goVideoCost"></span></button>
    </div>
  </aside>

  <section class="sheet">
    <div class="pickbar" id="pickbar" hidden><span id="pickText"></span><button id="pickDone">Done</button></div>
    <div class="sheethead">
      <h1>Contact sheet</h1>
      <span class="label" id="count"></span>
      <div class="chips filters" id="filters"></div>
    </div>
    <div class="strip"><div class="grid" id="grid"></div><div class="empty" id="empty" hidden><strong>Nothing developed yet</strong>Write a prompt on the left and make your first image.</div></div>
  </section>
</main>

<input type="file" id="file" accept="image/png,image/jpeg,image/webp" hidden>

<dialog id="detail"><div style="position:relative"><button class="x" data-close aria-label="Close">×</button><div class="dlg" id="detailBody"></div></div></dialog>

<dialog id="band"><div class="pane">
  <h2>Add disclaimer band</h2>
  <canvas class="preview" id="bandCanvas"></canvas>
  <div class="field"><label class="label" for="bandFirm">Firm</label><select id="bandFirm"></select></div>
  <div class="field"><label class="label" for="bandText">Disclaimer text</label><textarea id="bandText" style="min-height:80px"></textarea></div>
  <div class="field"><span class="label">Band</span><div class="chips" id="bandStyle"></div></div>
  <div class="field"><span class="label">Placement</span><div class="chips" id="bandPlace"></div></div>
  <div class="field"><label class="label" for="bandSize">Text size</label><input type="range" id="bandSize" min="14" max="40" value="26"></div>
  <p class="err" id="bandErr" hidden></p>
  <div class="row"><button class="iconbtn" data-close>Cancel</button><button class="go" id="bandSave" style="margin-left:auto;padding:10px 18px">Save as new image</button></div>
</div></dialog>

<dialog id="settings"><div class="pane">
  <div class="row"><h2>Settings</h2><button class="iconbtn" data-close style="margin-left:auto">Close</button></div>
  <div class="field">
    <label class="label" for="cap">Daily spend cap (USD)</label>
    <div class="row"><input type="number" id="cap" min="0" step="1"><button class="iconbtn" id="saveCap">Save</button></div>
    <span class="hint">Paid runs stop once today's spend would pass this. 0 turns the cap off.</span>
  </div>
  <div class="field">
    <span class="label">Firms and disclaimers</span>
    <div id="firms"></div>
    <input type="text" id="firmName" placeholder="Firm name, e.g. Weitz & Luxenberg">
    <textarea id="firmDisc" style="min-height:70px" placeholder="Exact disclaimer text as it must appear"></textarea>
    <button class="iconbtn" id="addFirm" style="align-self:flex-start">Add firm</button>
  </div>
  <div class="field">
    <span class="label">Model keys</span>
    <div class="facts" id="keys"></div>
    <span class="hint">Cloudflare models run on your account with no key. OpenRouter and Runway keys are stored as Worker secrets on <span class="mono">darkroom</span>. Ask Claude to add them.</span>
  </div>
  <a href="/logout" class="hint">Sign out</a>
</div></dialog>

<script>__APP_JS__</script>
</body>
</html>
`.replace('__APP_JS__', () => APP_JS);

const LOGIN_HTML = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Darkroom</title><meta name="robots" content="noindex">
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141311;color:#ece6da;font:400 15px/1.45 system-ui,sans-serif}
form{width:min(340px,88vw);display:flex;flex-direction:column;gap:14px}
.mark{display:flex;align-items:center;gap:10px;font-weight:600;font-size:22px;margin-bottom:8px}
.bulb{width:12px;height:12px;border-radius:50%;background:#e0452b;box-shadow:0 0 14px 3px rgba(224,69,43,.55)}
input{background:#1b1916;border:1px solid #2f2b26;border-radius:2px;padding:12px;color:inherit;font:inherit}
input:focus{outline:2px solid #e0452b;outline-offset:2px}
button{background:#e0452b;color:#fff;border:0;border-radius:2px;padding:12px;font:600 15px/1 system-ui,sans-serif;cursor:pointer}
.err{color:#ff8a73;margin:0;font-size:13px}
</style></head><body>
<form method="post" action="/login"><div class="mark"><span class="bulb"></span>Darkroom</div>
<input type="password" name="key" placeholder="Access key" autocomplete="current-password" autofocus required>
<!--ERR--><button>Sign in</button></form></body></html>
`;

