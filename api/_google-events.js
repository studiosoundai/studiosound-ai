// Google Calendar for the Artist Workspace (from the Black Flag pilot handoff).
// Reads the artist's primary calendar for the room's schedule, and writes release milestones as all-day
// events (marked so a second push updates them instead of making copies).
export const calendarScope = 'https://www.googleapis.com/auth/calendar.events';
const day = 86400000;
const API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

export function eventWindows(now, week) {
  const monday = new Date(now); monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const start = monday.getTime(), selected = start + 7 * day * week;
  const ranges = [[start - 2 * day, start + 30 * day], [selected - 2 * day, selected + 9 * day]].sort((a, b) => a[0] - b[0]);
  return ranges[0][1] >= ranges[1][0] ? [[ranges[0][0], Math.max(ranges[0][1], ranges[1][1])]] : ranges;
}

export async function readGoogleEvents(token, week, now = Date.now(), request = fetch) {
  const events = new Map(); let timeZone = 'UTC';
  for (const [start, end] of eventWindows(now, week)) {
    let page = '';
    do {
      const query = new URLSearchParams({ singleEvents: 'true', showDeleted: 'false', orderBy: 'startTime', maxResults: '2500',
        timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(),
        fields: 'nextPageToken,timeZone,items(id,status,summary,start(date,dateTime),end(date,dateTime),location)' });
      if (page) query.set('pageToken', page);
      const response = await request(API + '?' + query, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(9000) });
      if (!response.ok) { const err = new Error('Calendar read failed'); err.status = response.status; throw err; }
      const data = await response.json(); timeZone = data.timeZone || timeZone;
      for (const e of data.items || []) {
        if (!e.id || e.status === 'cancelled' || !e.start || !e.end) continue;
        const allDay = !!e.start.date, from = e.start.date || e.start.dateTime, to = e.end.date || e.end.dateTime;
        if (!from || !to) continue;
        events.set(e.id, { title: (e.summary || 'Busy').slice(0, 160), room: (e.location || '').slice(0, 120), start: from, end: to, allDay });
      }
      page = data.nextPageToken || '';
    } while (page);
  }
  return { connected: true, timeZone, events: [...events.values()], updatedAt: new Date(now).toISOString() };
}

const nextDay = d => new Date(Date.parse(d + 'T12:00:00Z') + day).toISOString().slice(0, 10);
// items: [{ key, title, date: 'YYYY-MM-DD', note? }] -> { added, updated }
export async function writeReleaseEvents(token, items, request = fetch) {
  let added = 0, updated = 0;
  for (const it of items) {
    const ssKey = String(it.key).slice(0, 120);
    // all-day (release milestones) or timed (sessions, shows, meetings Lil adds): it.time 'HH:MM', it.hours, it.zone
    const timed = /^\d{2}:\d{2}$/.test(it.time || '');
    const zone = it.zone || 'America/New_York';
    const endTime = timed ? (() => { const [h, m] = it.time.split(':').map(Number), mins = h * 60 + m + Math.round((Number(it.hours) > 0 ? Number(it.hours) : 1) * 60);
      const d2 = mins >= 1440 ? nextDay(it.date) : it.date, mm = mins % 1440; return d2 + 'T' + String(Math.floor(mm / 60)).padStart(2, '0') + ':' + String(mm % 60).padStart(2, '0') + ':00'; })() : null;
    const body = { summary: it.title, description: (it.note ? it.note + '\n\n' : '') + 'From your StudioSound Artist Workspace · studiosound.ai/app.html#workspace',
      ...(timed ? { start: { dateTime: it.date + 'T' + it.time + ':00', timeZone: zone }, end: { dateTime: endTime, timeZone: zone }, ...(it.location ? { location: it.location } : {}),
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }] } }
        : { start: { date: it.date }, end: { date: nextDay(it.date) }, transparency: 'transparent',
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 9 * 60 }] } }),   // all-day: 9am-ish the day before
      extendedProperties: { private: { ssKey } } };
    const find = await request(API + '?' + new URLSearchParams({ privateExtendedProperty: 'ssKey=' + ssKey, maxResults: '1', showDeleted: 'false', fields: 'items(id)' }),
      { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(9000) });
    if (!find.ok) { const err = new Error('Calendar write failed'); err.status = find.status; throw err; }
    const existing = ((await find.json()).items || [])[0];
    const r = await request(existing ? API + '/' + encodeURIComponent(existing.id) : API, {
      method: existing ? 'PATCH' : 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(9000) });
    if (!r.ok) { const err = new Error('Calendar write failed'); err.status = r.status; throw err; }
    existing ? updated++ : added++;
  }
  return { added, updated };
}
