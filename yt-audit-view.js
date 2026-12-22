/* StudioSound Channel Audit: draws an audit (from /api/yt-audit) into a container.
   Used by the public page (/audit) and the Studio tool (app#audit).
   renderAudit(el, audit, { locked: bool, onUnlock(), onThumb(brief), onPlan(plan) }) */
(function () {
  const css = `
.ya{--ya-bg:#0c0c14;--ya-bg2:#11111b;--ya-line:#1f1f2e;--ya-ink:#f4f4fa;--ya-muted:#a3a3bd;--ya-neon:#00FFD1;--ya-gold:#FFC83D;--ya-red:#ff7a7a;color:var(--ya-ink);font-family:'Sora',Arial,sans-serif;}
.ya *{box-sizing:border-box;}
.ya-card{background:var(--ya-bg);border:1px solid var(--ya-line);border-radius:18px;padding:22px;margin-top:14px;}
.ya-h{font-size:12px;font-weight:800;letter-spacing:.08em;color:var(--ya-muted);text-transform:uppercase;margin-bottom:12px;display:flex;align-items:center;gap:8px;justify-content:space-between;}
.ya-top{display:flex;gap:18px;align-items:center;flex-wrap:wrap;}
.ya-ch{display:flex;gap:12px;align-items:center;flex:1;min-width:220px;}
.ya-ch img{width:58px;height:58px;border-radius:50%;object-fit:cover;background:#222;}
.ya-ch b{font-size:19px;display:block;line-height:1.2;}
.ya-ch span{color:var(--ya-muted);font-size:13px;}
.ya-ring{width:112px;height:112px;border-radius:50%;display:grid;place-items:center;flex:none;}
.ya-ring div{width:90px;height:90px;border-radius:50%;background:var(--ya-bg);display:grid;place-items:center;text-align:center;}
.ya-ring b{font-size:32px;line-height:1;display:block;}
.ya-ring small{font-size:10px;color:var(--ya-muted);font-weight:700;letter-spacing:.06em;}
.ya-bars{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 18px;margin-top:18px;}
.ya-bar label{display:flex;justify-content:space-between;font-size:12px;color:var(--ya-muted);margin-bottom:5px;}
.ya-bar i{display:block;height:6px;border-radius:9px;background:var(--ya-line);overflow:hidden;}
.ya-bar i u{display:block;height:100%;border-radius:9px;}
.ya-sum{font-size:16px;line-height:1.6;margin-top:16px;}
.ya-nums{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;}
.ya-num{background:var(--ya-bg2);border:1px solid var(--ya-line);border-radius:12px;padding:12px 14px;}
.ya-num b{font-size:20px;display:block;}
.ya-num span{font-size:11.5px;color:var(--ya-muted);}
.ya-fix{display:flex;gap:12px;padding:14px 0;border-top:1px solid var(--ya-line);}
.ya-fix:first-of-type{border-top:0;padding-top:2px;}
.ya-n{width:26px;height:26px;border-radius:50%;background:var(--ya-bg2);border:1px solid var(--ya-line);display:grid;place-items:center;font-size:12px;font-weight:800;flex:none;}
.ya-fix b{font-size:15px;}
.ya-fix p{font-size:13.5px;color:var(--ya-muted);margin:4px 0 0;line-height:1.55;}
.ya-fix p.how{color:var(--ya-ink);}
.ya-chip{font-size:10px;font-weight:800;padding:2px 8px;border-radius:99px;margin-left:6px;vertical-align:2px;letter-spacing:.04em;}
.ya-chip.high{background:rgba(0,255,209,.14);color:var(--ya-neon);}
.ya-chip.medium{background:rgba(255,200,61,.14);color:var(--ya-gold);}
.ya-chip.low{background:rgba(163,163,189,.14);color:var(--ya-muted);}
.ya-rw{display:flex;gap:12px;padding:14px 0;border-top:1px solid var(--ya-line);}
.ya-rw:first-of-type{border-top:0;padding-top:2px;}
.ya-rw img{width:96px;height:54px;border-radius:8px;object-fit:cover;flex:none;background:#222;}
.ya-old{font-size:12.5px;color:var(--ya-muted);text-decoration:line-through;}
.ya-new{font-size:15px;font-weight:700;margin-top:3px;}
.ya-desc{font-size:13px;color:var(--ya-muted);margin-top:6px;white-space:pre-line;}
.ya-copy{background:transparent;border:1px solid var(--ya-line);color:var(--ya-ink);border-radius:99px;font:inherit;font-size:11.5px;font-weight:700;padding:4px 11px;cursor:pointer;margin:7px 6px 0 0;}
.ya-copy:hover{border-color:var(--ya-neon);}
.ya-list{margin:0;padding-left:18px;font-size:14px;line-height:1.6;}
.ya-list li{margin:5px 0;}
.ya-tbl{width:100%;border-collapse:collapse;font-size:12.5px;}
.ya-tbl th{text-align:left;color:var(--ya-muted);font-weight:700;padding:6px 8px;border-bottom:1px solid var(--ya-line);white-space:nowrap;}
.ya-tbl td{padding:7px 8px;border-bottom:1px solid var(--ya-line);vertical-align:top;}
.ya-scroll{overflow-x:auto;}
.ya-plan{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;}
.ya-plan .d{font-size:12px;color:var(--ya-muted);font-weight:700;white-space:nowrap;padding-top:12px;}
.ya-plan .p{padding:10px 0;border-bottom:1px solid var(--ya-line);}
.ya-plan .p b{font-size:14px;}
.ya-plan .p small{display:block;color:var(--ya-muted);font-size:12.5px;margin-top:2px;}
.ya-fmt{font-size:10px;font-weight:800;color:#05050a;background:var(--ya-neon);border-radius:99px;padding:2px 8px;margin-right:6px;vertical-align:1px;}
.ya-fmt.Short{background:var(--ya-gold);}
.ya-lock{position:relative;overflow:hidden;min-height:250px;}
.ya-lock .ya-blur{filter:blur(6px);opacity:.55;pointer-events:none;user-select:none;}
.ya-lock .ya-cta{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:20px;background:linear-gradient(180deg,rgba(5,5,10,.2),rgba(5,5,10,.85));}
.ya-cta b{font-size:17px;}
.ya-cta p{color:var(--ya-muted);font-size:13.5px;margin:6px 0 14px;max-width:44ch;}
.ya-btn{background:var(--ya-neon);color:#05050a;border:0;border-radius:99px;font:inherit;font-weight:800;font-size:14px;padding:12px 22px;cursor:pointer;}
.ya-foot{font-size:11.5px;color:var(--ya-muted);margin-top:14px;}
@media (max-width:600px){.ya-card{padding:16px;border-radius:14px}.ya-rw img{width:72px;height:40px}.ya-ring{width:96px;height:96px}.ya-ring div{width:76px;height:76px}.ya-ring b{font-size:26px}}
`;
  const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = n => n == null ? '–' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K' : String(Math.round(n));
  const color = s => s >= 75 ? '#00FFD1' : s >= 55 ? '#FFC83D' : '#ff7a7a';
  const grade = s => s >= 85 ? 'STRONG' : s >= 70 ? 'GOOD' : s >= 55 ? 'FAIR' : 'NEEDS WORK';
  const LABEL = { consistency: 'Upload rhythm', titles: 'Titles', descriptions: 'Descriptions', discoverability: 'Discoverability', engagement: 'Engagement', format_mix: 'Shorts + long mix', momentum: 'Momentum' };
  const DAYS = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };
  function inject() { if (document.getElementById('ya-css')) return; const s = document.createElement('style'); s.id = 'ya-css'; s.textContent = css; document.head.appendChild(s); }
  function copyBtn(text, label) { return `<button type="button" class="ya-copy" data-copy="${esc(text)}">${esc(label || 'Copy')}</button>`; }
  function lockCard(title, inner, why) {
    return `<div class="ya-card ya-lock"><div class="ya-blur">${inner}</div>
<div class="ya-cta"><b>${esc(title)}</b><p>${esc(why)}</p><button type="button" class="ya-btn" data-unlock="1">Get the full audit free</button></div></div>`;
  }
  window.renderAudit = function (el, a, opts = {}) {
    inject();
    const ch = a.channel || {}, n = a.numbers || {}, locked = !!opts.locked;
    const bars = Object.entries(a.scores || {}).map(([k, v]) => `<div class="ya-bar"><label><span>${esc(LABEL[k] || k)}</span><b>${v}</b></label><i><u style="width:${v}%;background:${color(v)}"></u></i></div>`).join('');
    const best = (n.best_days || [])[0];
    const nums = [
      [num(n.median_views), 'typical views per video'],
      [n.upload_every_days == null ? '–' : n.upload_every_days <= 1 ? 'every day' : 'every ' + n.upload_every_days + ' days', 'upload rhythm'],
      [n.last_upload_days_ago == null ? '–' : n.last_upload_days_ago < 1 ? 'today' : n.last_upload_days_ago < 2 ? 'yesterday' : n.last_upload_days_ago + ' days ago', 'last upload'],
      [n.shorts_share + '%', 'of uploads are Shorts'],
      [n.median_engagement_pct + '%', 'likes + comments per view'],
      [best ? DAYS[best.day] || best.day : '–', 'best day to post (from your numbers)'],
    ].map(([b, s]) => `<div class="ya-num"><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join('');
    const fixes = (a.fixes || []).map((f, i) => `<div class="ya-fix"><div class="ya-n">${i + 1}</div><div><b>${esc(f.title)}</b><span class="ya-chip ${esc(f.impact || 'medium')}">${esc(String(f.impact || 'medium').toUpperCase())}</span>
<p>${esc(f.why)}</p><p class="how">${esc(f.how)}</p></div></div>`).join('');
    const rws = (a.rewrites || []).map(r => `<div class="ya-rw">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}<div style="min-width:0">
<div class="ya-old">${esc(r.old_title)}</div><div class="ya-new">${esc(r.title)}</div>${r.description_opening ? `<div class="ya-desc">${esc(r.description_opening)}</div>` : ''}
<div style="font-size:12px;color:var(--ya-muted);margin-top:5px;">${esc(r.why || '')}</div>
${copyBtn(r.title, 'Copy title')}${r.description_opening ? copyBtn(r.description_opening, 'Copy description') : ''}<a class="ya-copy" style="text-decoration:none;display:inline-block" href="https://studio.youtube.com/video/${esc(r.video_id)}/edit" target="_blank" rel="noopener">Edit in YouTube Studio</a></div></div>`).join('');
    const top = (a.top || []).map(v => `<li><a href="https://youtu.be/${esc(v.id)}" target="_blank" rel="noopener" style="color:inherit">${esc(v.title)}</a> <span style="color:var(--ya-muted)">· ${num(v.views)} views${v.short ? ' · Short' : ''}</span></li>`).join('');

    let html = `<div class="ya">
<div class="ya-card"><div class="ya-top">
  <div class="ya-ch">${ch.thumb ? `<img src="${esc(ch.thumb)}" alt="" referrerpolicy="no-referrer">` : ''}<div><b>${esc(ch.title)}</b><span>${esc(ch.handle || '')}${ch.subscribers != null ? ' · ' + num(ch.subscribers) + ' subscribers' : ''} · ${n.videos_checked} videos checked</span></div></div>
  <div class="ya-ring" style="background:conic-gradient(${color(a.score)} ${a.score * 3.6}deg,#1f1f2e 0)"><div><span><b>${a.score}</b><small>${grade(a.score)}</small></span></div></div>
</div><div class="ya-bars">${bars}</div><div class="ya-sum">${esc(a.summary || '')}</div></div>
<div class="ya-card"><div class="ya-h">Your numbers</div><div class="ya-nums">${nums}</div></div>
<div class="ya-card"><div class="ya-h">${locked ? 'Top 3 fixes' : 'Fixes, ranked by impact'}</div>${fixes}</div>
<div class="ya-card"><div class="ya-h">Title${(a.rewrites || []).length > 1 ? 's' : ''} rewritten for more clicks</div>${rws || '<p style="color:var(--ya-muted);font-size:13px">Your titles are in good shape.</p>'}</div>
${top ? `<div class="ya-card"><div class="ya-h">What's working best right now</div><ol class="ya-list">${top}</ol></div>` : ''}`;

    if (locked) {
      const fake = ['Upload rhythm: they post every 3 days', 'Their Shorts run 25 to 40 seconds', 'Titles lead with the payoff', 'Videos run 6 to 9 minutes'].map(x => `<li>${x}</li>`).join('');
      const fakePlan = [1, 3, 5, 8, 10, 12].map(d => `<div class="d">Day ${d}</div><div class="p"><b><span class="ya-fmt ${d % 2 ? 'Short' : ''}">${d % 2 ? 'Short' : 'Video'}</span>A title made for your channel</b><small>What it is and why it fits</small></div>`).join('');
      html += lockCard('Similar channels compared', `<ol class="ya-list">${fake}</ol>`, 'We find channels like yours that are growing and show exactly what they do differently.')
        + lockCard('Your 30-day YouTube plan', `<div class="ya-plan">${fakePlan}</div>`, 'Ready-to-use titles, Shorts between long videos, on the days your audience watches.')
        + lockCard('Topic ideas + thumbnail ideas', `<ol class="ya-list">${fake}</ol>`, 'What to make next, and what each thumbnail should show.')
        + lockCard('Every video, checked', `<ol class="ya-list">${fake}${fake}</ol>`, 'Titles, descriptions, tags and views per day for your last 50 uploads.');
    } else {
      const sim = (a.similar || []).map(s => `<tr><td><b>${esc(s.title)}</b><br><span style="color:var(--ya-muted)">${esc(s.handle || '')}</span></td><td>${num(s.subscribers)}</td><td>${num(s.median_views)}</td><td>${s.upload_every_days == null ? '–' : 'every ' + s.upload_every_days + 'd'}</td><td>${s.shorts_share}%</td></tr>`).join('');
      const you = `<tr style="color:var(--ya-neon)"><td><b>You</b></td><td>${num(ch.subscribers)}</td><td>${num(n.median_views)}</td><td>${n.upload_every_days == null ? '–' : 'every ' + n.upload_every_days + 'd'}</td><td>${n.shorts_share}%</td></tr>`;
      const take = ((a.benchmark && a.benchmark.takeaways) || []).map(t => `<li>${esc(t)}</li>`).join('');
      if (sim || take) html += `<div class="ya-card"><div class="ya-h">Similar channels compared</div>${sim ? `<div class="ya-scroll"><table class="ya-tbl"><tr><th>Channel</th><th>Subs</th><th>Typical views</th><th>Uploads</th><th>Shorts</th></tr>${you}${sim}</table></div>` : ''}${take ? `<ol class="ya-list" style="margin-top:14px">${take}</ol>` : ''}</div>`;
      const plan = (a.plan || []);
      if (plan.length) {
        const planText = plan.map(p => `${p.date} · ${p.format}: ${p.title}${p.idea ? ' (' + p.idea + ')' : ''}`).join('\n');
        html += `<div class="ya-card"><div class="ya-h"><span>Your 30-day YouTube plan</span><span>${copyBtn(planText, 'Copy the plan')}${opts.onPlan ? '<button type="button" class="ya-copy" data-plan="1">Add to my calendar</button>' : ''}</span></div><div class="ya-plan">`
          + plan.map(p => `<div class="d">${esc(new Date(p.date + 'T12:00:00Z').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }))}</div><div class="p"><b><span class="ya-fmt ${esc(String(p.format || '').split(' ')[0])}">${esc(p.format)}</span>${esc(p.title)}</b><small>${esc(p.idea || '')}${p.why ? ' · ' + esc(p.why) : ''}</small></div>`).join('') + '</div></div>';
      }
      const gaps = (a.topic_gaps || []).map(g => `<li><b>${esc(g.idea)}</b><br><span style="color:var(--ya-muted)">${esc(g.why)}</span></li>`).join('');
      if (gaps) html += `<div class="ya-card"><div class="ya-h">Topics you're missing</div><ol class="ya-list">${gaps}</ol></div>`;
      const th = (a.thumbnails || []).map((t, i) => `<li><b>${esc(t.for)}</b><br><span style="color:var(--ya-muted)">${esc(t.brief)}</span><br>${opts.onThumb ? `<button type="button" class="ya-copy" data-thumb="${i}">Start it in Cover Art</button>` : copyBtn(t.brief, 'Copy brief')}</li>`).join('');
      if (th) html += `<div class="ya-card"><div class="ya-h">Thumbnail ideas</div><ol class="ya-list">${th}</ol></div>`;
      const vids = (a.videos || []);
      if (vids.length) html += `<div class="ya-card"><details><summary class="ya-h" style="cursor:pointer;list-style:none">Every video checked (${vids.length}) <span>Show ▾</span></summary><div class="ya-scroll"><table class="ya-tbl"><tr><th>Video</th><th>Views</th><th>Per day</th><th>Engage</th><th>Title</th><th>Desc</th><th>Tags</th></tr>`
        + vids.map(v => `<tr><td><a href="https://youtu.be/${esc(v.id)}" target="_blank" rel="noopener" style="color:inherit">${esc(v.title)}</a><br><span style="color:var(--ya-muted)">${esc(v.published)}${v.short ? ' · Short' : ' · ' + v.minutes + 'm'}</span></td><td>${num(v.views)}</td><td>${num(v.per_day)}</td><td>${v.engagement}%</td><td style="color:${v.title_len >= 30 && v.title_len <= 70 ? 'inherit' : 'var(--ya-gold)'}">${v.title_len} ch</td><td style="color:${v.desc_len >= 200 ? 'inherit' : 'var(--ya-gold)'}">${v.desc_len} ch</td><td>${v.tags || '–'}</td></tr>`).join('') + '</table></div></details></div>';
    }
    html += `<div class="ya-foot">Audit from public YouTube data on ${esc(new Date(a.made).toLocaleDateString())}. Views per day count from each upload date.</div></div>`;
    el.innerHTML = html;
    el.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.copy); const t = b.textContent; b.textContent = 'Copied'; setTimeout(() => b.textContent = t, 1400); } catch (e) {} });
    el.querySelectorAll('[data-unlock]').forEach(b => b.onclick = () => opts.onUnlock && opts.onUnlock());
    el.querySelectorAll('[data-thumb]').forEach(b => b.onclick = () => opts.onThumb && opts.onThumb(a.thumbnails[+b.dataset.thumb], b));
    el.querySelectorAll('[data-plan]').forEach(b => b.onclick = () => opts.onPlan && opts.onPlan(a.plan, b));
  };
})();
