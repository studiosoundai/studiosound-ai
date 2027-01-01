// The branded welcome email, sent once per artist AFTER they confirm their email
// (sent at sign-up, its "Open Your Studio" button led to a sign-in that failed until the account was confirmed).
// Sent by new-user-hook when the account is already confirmed (e.g. Google sign-in), otherwise by /api/welcome
// on the artist's first visit to the app. app_metadata.welcomed stops it from ever going out twice.
const svc = () => ({ apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' });
export async function authUser(id) {
  const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(id), { headers: svc() });
  return r.ok ? await r.json() : null;
}
export async function setAppMeta(user, patch) {
  await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(user.id), { method: 'PUT', headers: svc(),
    body: JSON.stringify({ app_metadata: Object.assign({}, user.app_metadata || {}, patch) }) });
}
export async function markWelcomed(user) {
  await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(user.id), { method: 'PUT', headers: svc(),
    body: JSON.stringify({ app_metadata: Object.assign({}, user.app_metadata || {}, { welcomed: true }) }) });
}
export const welcomeHtml = firstName => {
  const row = (name, what) => `<tr><td style="padding:10px 0;border-top:1px solid #1e1e2e;color:#ffffff;font-size:14px;font-weight:700;width:150px;vertical-align:top;">${name}</td><td style="padding:10px 0;border-top:1px solid #1e1e2e;color:#a0a0b8;font-size:14px;line-height:1.6;">${what}</td></tr>`;
  return `
  <div style="background:#05050a;padding:40px 20px;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:560px;margin:auto;background:#0b0b14;border:1px solid #1e1e2e;border-radius:16px;padding:36px;">
      <img src="https://raw.githubusercontent.com/studiosoundai/studiosound-ai/main/fox-side-logo.png.png" alt="StudioSound.ai" width="150" style="display:block;margin-bottom:24px;border:0;"/>
      <h1 style="color:#ffffff;font-size:22px;line-height:1.3;margin:0 0 10px;">Welcome to StudioSound, ${firstName}</h1>
      <p style="color:#a0a0b8;font-size:14px;line-height:1.7;margin:0 0 18px;">Your account is ready. Here is what you can do in your studio:</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:0 0 26px;">
        ${row('Cover Art', 'Two versions per idea, ready for every store at 3000 × 3000')}
        ${row('Lyric Videos', 'Upload your song and your lyrics are timed for you')}
        ${row('Lyric Writer', 'Write in English, Spanish or both')}
        ${row('Release Planner', 'A release plan built around you and your audience')}
        ${row('Free tools', 'Cover Resizer, MP3 to WAV, Audio Trimmer and Split Sheets')}
      </table>
      <a href="https://studiosound.ai/app" style="display:inline-block;background:#00FFD1;color:#05050a;font-weight:800;font-size:14px;padding:14px 28px;border-radius:10px;text-decoration:none;">Open your studio</a>
      <p style="color:#a0a0b8;font-size:13px;line-height:1.7;margin:26px 0 0;">Connect with other artists in the <a href="https://discord.gg/SN6uRybqK" style="color:#00FFD1;font-weight:700;text-decoration:none;">StudioSound Discord</a>.</p>
      <p style="color:#5a5a72;font-size:12px;margin:26px 0 0;">Create. Release. Elevate.<br/>The StudioSound Team</p>
    </div>
    <p style="color:#5a5a72;font-size:11px;text-align:center;margin-top:18px;">StudioSound.ai · You are receiving this because you created a StudioSound account.</p>
  </div>`;
};
export async function sendWelcome(user, fullName) {
  const firstName = String(fullName || (user.user_metadata && (user.user_metadata.first_name || user.user_metadata.full_name)) || '').split(' ')[0].replace(/[<>&"]/g, '') || 'artist';
  const r = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': 'ss-welcome-' + user.id },
    body: JSON.stringify({ from: 'StudioSound.ai <hello@studiosound.ai>', to: [user.email], subject: 'Welcome to StudioSound: your studio is ready', html: welcomeHtml(firstName) }) });
  if (!r.ok) throw new Error('welcome email ' + r.status);
  await markWelcomed(user);
}
