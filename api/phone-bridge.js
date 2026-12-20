import crypto from 'node:crypto';
import { accountUser, isFounder } from './_usage.js';
import { db } from './_watch.js';

// StudioSound Phone Bridge: hands finished clips to the phones in a CXT box (Saad's studio PC).
// The bridge program on that PC (phone-bridge/StudioSound-Phone-Bridge.ps1) talks to CXT Group Control locally
// and to this endpoint with its own key. It only PREPARES posts: the clip lands in each phone's gallery and the
// caption on its clipboard; a person posts in the app (trending sounds, and no automated posting).
//
// Studio side (signed in, founder only for now):
//   POST { action:'key' }                                   -> { key }   new bridge key, shown once (replaces the old one)
//   POST { action:'status' }                                -> { connected, last_seen, cxt_ok, devices:[{deviceId,no,name,groupIds}] }
//   POST { action:'send', deviceIds:[..], videoUrl, caption, note } -> { job }
//   POST { action:'jobs' }                                  -> { jobs:[..] } latest 30
//   POST { action:'label', deviceId, brand, page }          -> { labels }  which brand/page a phone posts for
//   POST { action:'history', videoUrl }                     -> { sent:{deviceId: iso} }  which phones already got this clip
// Bridge side (header X-Bridge-Key):
//   POST { action:'hello', devices:[..], groups:[{id,name}], cxt_ok } -> { ok }
//   POST { action:'next' }                                  -> { jobs:[..] } pending jobs, marked sent
//   POST { action:'done', id, ok, result }                  -> { ok }

const hash = k => crypto.createHash('sha256').update('ss-bridge|' + k).digest('hex');
const UUID = /^[0-9a-f-]{36}$/i;
const enc = encodeURIComponent;
const ONLINE_MS = 2 * 60 * 1000;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  try {
    // ---------- the bridge program ----------
    const bridgeKey = String(req.headers['x-bridge-key'] || '');
    if (bridgeKey) {
      if (bridgeKey.length < 40) return res.status(401).json({ error: 'Bad bridge key.' });
      const [br] = (await db('phone_bridges?key_hash=eq.' + hash(bridgeKey) + '&select=owner_id')) || [];
      if (!br) return res.status(401).json({ error: 'This bridge key isn’t valid any more. Make a new one in the Studio.' });
      const owner = br.owner_id;
      if (b.action === 'hello') {
        const devices = (Array.isArray(b.devices) ? b.devices : []).slice(0, 200).map(d => ({
          deviceId: String(d.deviceId || '').slice(0, 80), no: Number(d.no) || 0, name: String(d.name || '').slice(0, 60),
          groupIds: Array.isArray(d.groupIds) ? d.groupIds.slice(0, 20) : [] })).filter(d => d.deviceId);
        const groups = (Array.isArray(b.groups) ? b.groups : []).slice(0, 100).map(g => ({ id: Number(g.id) || 0, name: String(g.name || '').slice(0, 60) })).filter(g => g.id && g.name);
        await db('phone_bridges?owner_id=eq.' + owner, { method: 'PATCH', body: { devices, groups, cxt_ok: !!b.cxt_ok, last_seen: new Date().toISOString() } });
        return res.json({ ok: true });
      }
      if (b.action === 'next') {
        await db('phone_bridges?owner_id=eq.' + owner, { method: 'PATCH', body: { last_seen: new Date().toISOString() } });
        const jobs = (await db('phone_jobs?owner_id=eq.' + owner + '&status=eq.pending&order=created_at.asc&limit=5&select=id,device_ids,video_url,file_name,caption,note,ai')) || [];
        for (const j of jobs) await db('phone_jobs?id=eq.' + j.id + '&status=eq.pending', { method: 'PATCH', body: { status: 'sent', updated_at: new Date().toISOString() } });
        return res.json({ jobs });
      }
      if (b.action === 'done') {
        if (!UUID.test(b.id || '')) return res.status(400).json({ error: 'Which job?' });
        await db('phone_jobs?id=eq.' + b.id + '&owner_id=eq.' + owner, { method: 'PATCH',
          body: { status: b.ok ? 'done' : 'failed', result: b.result && typeof b.result === 'object' ? b.result : { message: String(b.result || '').slice(0, 500) }, updated_at: new Date().toISOString() } });
        return res.json({ ok: true });
      }
      return res.status(400).json({ error: 'Unknown action.' });
    }

    // ---------- the Studio ----------
    const user = await accountUser(req);
    if (!user || user.denied) return res.status(401).json({ error: 'Sign in first.' });
    if (!isFounder(user.actor_email || user.email)) return res.status(403).json({ error: 'The phone bridge is only for the StudioSound team right now.' });
    const owner = user.id;

    if (b.action === 'key') {
      const key = 'ssb_' + crypto.randomBytes(24).toString('hex');
      await db('phone_bridges?on_conflict=owner_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: { owner_id: owner, key_hash: hash(key) } });
      return res.json({ key });
    }
    if (b.action === 'status') {
      const [br] = (await db('phone_bridges?owner_id=eq.' + owner + '&select=devices,groups,labels,cxt_ok,last_seen')) || [];
      if (!br) return res.json({ connected: false, setup: false, devices: [], groups: [], labels: {} });
      const online = !!(br.last_seen && Date.now() - Date.parse(br.last_seen) < ONLINE_MS);
      // each phone's brand: what you set in StudioSound, else its CXT group name
      const groupName = Object.fromEntries((br.groups || []).map(g => [g.id, g.name])), labels = br.labels || {};
      const devices = (br.devices || []).map(d => ({ ...d, brand: (labels[d.deviceId] && labels[d.deviceId].brand) || (d.groupIds || []).map(id => groupName[id]).find(Boolean) || '', page: (labels[d.deviceId] && labels[d.deviceId].page) || '' }));
      return res.json({ setup: true, connected: online, last_seen: br.last_seen, cxt_ok: br.cxt_ok, devices, groups: br.groups || [], labels });
    }
    if (b.action === 'send') {
      const ids = (Array.isArray(b.deviceIds) ? b.deviceIds : String(b.deviceIds || '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 100);
      const videoUrl = String(b.videoUrl || '');
      const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
      if (!ids.length) return res.status(400).json({ error: 'Pick at least one phone.' });
      if (!videoUrl.startsWith(base + '/storage/v1/object/public/') && !/^https:\/\/cdn\.pixabay\.com\//.test(videoUrl)) return res.status(400).json({ error: 'That clip has to be saved in StudioSound first.' });
      const ext = (videoUrl.split('?')[0].match(/\.(mp4|mov|webm|jpg|jpeg|png)$/i) || [, 'mp4'])[1].toLowerCase();
      const name = String(b.name || 'clip').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'clip';
      const before = await sentTo(owner, videoUrl);
      const repeats = ids.filter(id => before[id]);
      if (repeats.length && b.allowRepeats !== true) return res.status(409).json({ error: 'Some of these phones already got this clip.', repeats: Object.fromEntries(repeats.map(id => [id, before[id]])) });
      const [job] = (await db('phone_jobs', { method: 'POST', headers: { Prefer: 'return=representation' }, body: {
        owner_id: owner, device_ids: ids.join(','), video_url: videoUrl, file_name: 'studiosound-' + name + '-' + Date.now().toString(36) + '.' + ext,
        caption: String(b.caption || '').slice(0, 2200), note: b.note ? String(b.note).slice(0, 120) : null, ai: b.ai === true } })) || [];
      return res.json({ job });
    }
    if (b.action === 'label') {
      const id = String(b.deviceId || '').slice(0, 80);
      if (!id) return res.status(400).json({ error: 'Which phone?' });
      const [br] = (await db('phone_bridges?owner_id=eq.' + owner + '&select=labels')) || [];
      if (!br) return res.status(400).json({ error: 'Set up the Phone Bridge first.' });
      const labels = br.labels || {};
      const brand = String(b.brand || '').trim().slice(0, 40), page = String(b.page || '').trim().replace(/^@?/, b.page && String(b.page).trim() ? '@' : '').slice(0, 40);
      if (brand || page) labels[id] = { brand, page }; else delete labels[id];
      await db('phone_bridges?owner_id=eq.' + owner, { method: 'PATCH', body: { labels } });
      return res.json({ labels });
    }
    if (b.action === 'history') {
      const sent = await sentTo(owner, String(b.videoUrl || ''));
      return res.json({ sent });
    }
    if (b.action === 'jobs') {
      const jobs = (await db('phone_jobs?owner_id=eq.' + owner + '&order=created_at.desc&limit=30&select=id,device_ids,file_name,caption,note,status,result,created_at,updated_at')) || [];
      return res.json({ jobs });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('phone-bridge', e.message);
    return res.status(500).json({ error: 'Something went wrong.' });
  }
}

// which phones already got this clip, and when (queued, on its way, or landed)
async function sentTo(owner, videoUrl) {
  const out = {};
  if (!videoUrl) return out;
  const rows = (await db('phone_jobs?owner_id=eq.' + owner + '&video_url=eq.' + enc(videoUrl) + '&status=neq.failed&order=created_at.desc&limit=50&select=device_ids,status,result,created_at')) || [];
  for (const r of rows) {
    const ids = r.status === 'done' ? ((r.result && r.result.on) || []) : String(r.device_ids || '').split(',');
    for (const id of ids) if (id && !out[id]) out[id] = r.created_at;
  }
  return out;
}
