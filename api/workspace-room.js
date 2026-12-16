import { db } from './_watch.js';
import { workspaceAccess, canAct, managerDenied } from './workspace.js';

// Saves and loads the artist's room (release, crew names, history, boards) so it follows them across devices.
// The artist and their managers can open it; only the artist or a full-control manager can save changes.
const fields = new Set('song date direction agent engineer metTeam ran releaseConfirmed lyrics merchDetails caption captionApproved socialDestination pageCaptions money paceDismissed inboxTask inboxDone reminders history studioBoards releaseScope'.split(' '));
const table = 'workspace_room_state';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'method' });
    const w = await workspaceAccess(req);
    if (!w.ok) return res.status(w.status).json({ error: w.reason === 'signin' ? 'Sign in to Studio Sound.' : 'Open your own Premium account.' });
    if (req.method === 'POST' && !canAct(w)) return res.status(403).json({ error: managerDenied });
    const target = table + '?owner_id=eq.' + encodeURIComponent(w.accountId);
    const read = async () => { const [row] = await db(target + '&select=revision,state'); return { revision: row?.revision || 0, state: row?.state || null }; };
    if (req.method === 'GET') return res.json(await read());
    const { revision, state } = req.body || {};
    if (!Number.isSafeInteger(revision) || revision < 0 || !state || Array.isArray(state) || typeof state !== 'object' || Object.keys(state).some(k => !fields.has(k)) ||
      typeof state.song !== 'string' || typeof state.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.date) || !Array.isArray(state.history) || !Array.isArray(state.studioBoards) || (state.releaseScope !== undefined && (typeof state.releaseScope !== 'string' || state.releaseScope.length > 400)) || JSON.stringify(state).length > 650000)
      return res.status(400).json({ error: 'The workspace session could not be saved.' });
    const next = { state, revision: revision + 1 };
    const rows = revision === 0
      ? await db(table + '?on_conflict=owner_id&select=revision', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: { owner_id: w.accountId, ...next } })
      : await db(target + '&revision=eq.' + revision + '&select=revision', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: next });
    if (!rows?.length) return res.json({ conflict: true, ...await read() });
    return res.json({ revision: rows[0].revision });
  } catch (e) { return res.status(503).json({ error: 'Workspace sync is unavailable.' }); }
}
