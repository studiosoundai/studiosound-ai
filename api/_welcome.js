// The branded welcome email, sent once per artist AFTER they confirm their email
// (sent at sign-up, its "Open Your Studio" button led to a sign-in that failed until the account was confirmed).
// Sent by new-user-hook when the account is already confirmed (e.g. Google sign-in), otherwise by /api/welcome
// on the artist's first visit to the app. app_metadata.welcomed stops it from ever going out twice.
const svc = () => ({ apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' });
export async function authUser(id) {
  const r = await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(id), { headers: svc() });
  return r.ok ? await r.json() : null;
}
export async function markWelcomed(user) {
  await fetch(process.env.SUPABASE_URL + '/auth/v1/admin/users/' + encodeURIComponent(user.id), { method: 'PUT', headers: svc(),
    body: JSON.stringify({ app_metadata: Object.assign({}, user.app_metadata || {}, { welcomed: true }) }) });
}
export const welcomeHtml = firstName => `
  <div style="background:#05050a;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:560px;margin:auto;background:#0b0b14;border:1px solid #1e1e2e;border-radius:16px;padding:36px;">
      <img src="https://raw.githubusercontent.com/studiosoundai/studiosound-ai/main/fox-side-logo.png.png" alt="StudioSound.ai" width="150" style="display:block;margin-bottom:24px;"/>
      <h1 style="color:#ffffff;font-size:22px;margin:0 0 8px;">Welcome to the studio, ${firstName} 🦊</h1>
      <p style="color:#a0a0b8;font-size:14px;line-height:1.7;margin:0 0 22px;">Your account is live. Here's what's waiting for you:</p>
      <p style="color:#e8e8f5;font-size:14px;line-height:2.0;margin:0 0 24px;">
        🎨 <strong>Cover Art Generator</strong> — two versions per prompt, DSP-ready 3000×3000<br/>
        🎬 <strong>Lyric Video Creator</strong> — drop your song, AI pulls your lyrics + timing<br/>
        ✍️ <strong>AI Lyric Writer</strong> — English, Spanish & Spanglish<br/>
        🚀 <strong>Release Planner</strong> — researches you across the web, builds your rollout<br/>
        🆓 <strong>Free tools</strong> — Cover Resizer, MP3→WAV, Trimmer, Split Sheets
      </p>
      <a href="https://studiosound.ai/app" style="display:inline-block;background:#00FFD1;color:#05050a;font-weight:800;font-size:14px;padding:14px 28px;border-radius:10px;text-decoration:none;">Open Your Studio →</a>
      <p style="color:#a0a0b8;font-size:13px;line-height:1.7;margin:26px 0 0;">Join the community — artists sharing covers, strategies, and wins:<br/>
      <a href="https://discord.gg/SN6uRybqK" style="color:#00FFD1;font-weight:700;text-decoration:none;">→ StudioSound Discord</a></p>
      <p style="color:#5a5a72;font-size:12px;margin:26px 0 0;">Create. Release. Elevate.<br/>— The StudioSound.ai Team</p>
    </div>
    <p style="color:#5a5a72;font-size:11px;text-align:center;margin-top:18px;">StudioSound.ai · You're receiving this because you created an account.</p>
  </div>`;
export async function sendWelcome(user, fullName) {
  const firstName = String(fullName || (user.user_metadata && (user.user_metadata.first_name || user.user_metadata.full_name)) || '').split(' ')[0].replace(/[<>&"]/g, '') || 'artist';
  const r = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': 'ss-welcome-' + user.id },
    body: JSON.stringify({ from: 'StudioSound.ai <hello@studiosound.ai>', to: [user.email], subject: 'Welcome to the studio 🦊 — everything is ready', html: welcomeHtml(firstName) }) });
  if (!r.ok) throw new Error('welcome email ' + r.status);
  await markWelcomed(user);
}
