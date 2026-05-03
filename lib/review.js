import { writeFileSync } from 'node:fs';
import path from 'node:path';

export function buildReview(library, combos, outputDir, cacheBust = '') {
  const stamp = cacheBust || Date.now();
  const html = renderHTML(library, combos, stamp);
  const dest = path.join(outputDir, 'review.html');
  writeFileSync(dest, html, 'utf8');
  console.log(`[B04] Review dashboard → ${dest}`);
}

function renderHTML(library, combos, stamp) {
  const byCreator = {};
  for (const clip of library) {
    (byCreator[clip.creator] = byCreator[clip.creator] || []).push(clip);
  }

  const clipSection = Object.entries(byCreator).map(([creator, clips]) => `
    <section class="creator-group">
      <h2>${creator}</h2>
      <div class="clip-grid">
        ${clips.map(clip => renderClipCard(clip, stamp)).join('')}
      </div>
    </section>
  `).join('');

  const comboSection = Object.entries(combos).map(([id, combo]) => `
    <section class="combo">
      <h2>Combo ${id} — ${esc(combo.label)}</h2>
      <p class="combo-creator">Creator: ${combo.creator}</p>
      <div class="combo-sequence">
        ${combo.sequence.map(item => renderSequenceItem(item, stamp)).join('')}
      </div>
      <button class="play-combo" data-combo="${id}" onclick="playCombo('${id}')">▶ Play sequence</button>
    </section>
  `).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Brief 04 — Review Dashboard</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #0f0f0f; color: #eee; padding: 24px; }
    h1 { font-size: 1.5rem; margin-bottom: 24px; color: #fff; }
    h2 { font-size: 1.1rem; margin: 24px 0 12px; color: #ccc; border-bottom: 1px solid #333; padding-bottom: 6px; }
    section.creator-group, section.combo { margin-bottom: 40px; }

    /* Clip grid */
    .clip-grid { display: flex; flex-wrap: wrap; gap: 16px; }
    .clip-card {
      background: #1a1a1a; border: 1px solid #333; border-radius: 8px;
      padding: 10px; width: 160px; position: relative;
    }
    .clip-card.flagged { border-color: #e85; }
    .clip-card video { width: 100%; aspect-ratio: 9/16; object-fit: cover; border-radius: 4px; background: #000; cursor: pointer; }
    .clip-id { font-size: 0.65rem; color: #888; margin: 6px 0 4px; word-break: break-all; }
    .clip-text { font-size: 0.7rem; color: #bbb; margin-bottom: 8px; line-height: 1.4; }
    .clip-meta { font-size: 0.65rem; color: #666; margin-bottom: 8px; }
    .clip-actions { display: flex; gap: 6px; }
    .btn-keep, .btn-regen {
      flex: 1; border: none; border-radius: 4px; cursor: pointer;
      font-size: 0.7rem; padding: 4px 0;
    }
    .btn-keep { background: #1a4a1a; color: #4c4; }
    .btn-keep.active { background: #2a6a2a; }
    .btn-regen { background: #4a2a1a; color: #e84; }
    .btn-regen.active { background: #6a3a1a; }
    .clip-status { font-size: 0.65rem; margin-top: 4px; text-align: center; }
    .status-done { color: #4c4; }
    .status-failed { color: #e44; }
    .status-pending { color: #888; }

    /* Combo */
    .combo-creator { font-size: 0.8rem; color: #888; margin-bottom: 10px; }
    .combo-sequence { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
    .seq-item {
      background: #1a1a1a; border: 1px solid #333; border-radius: 6px;
      padding: 8px; width: 120px; text-align: center; font-size: 0.65rem;
    }
    .seq-item.manual { border-style: dashed; color: #888; background: #111; }
    .seq-item video { width: 100%; aspect-ratio: 9/16; object-fit: cover; border-radius: 3px; background: #000; }
    .seq-beat { color: #666; margin-top: 4px; }
    .seq-file { color: #aaa; word-break: break-all; }
    .play-combo {
      margin-top: 12px; background: #1a3a5a; color: #4af; border: 1px solid #4af;
      border-radius: 6px; padding: 6px 16px; cursor: pointer; font-size: 0.8rem;
    }

    /* Tabs */
    .tabs { display: flex; gap: 12px; margin-bottom: 32px; }
    .tab {
      background: #1a1a1a; border: 1px solid #333; border-radius: 6px;
      padding: 8px 20px; cursor: pointer; font-size: 0.9rem; color: #aaa;
    }
    .tab.active { background: #1a3a5a; color: #4af; border-color: #4af; }
    .tab-content { display: none; }
    .tab-content.active { display: block; }

    /* Save bar */
    .save-bar {
      position: fixed; bottom: 0; left: 0; right: 0;
      background: #111; border-top: 1px solid #333; padding: 12px 24px;
      display: flex; align-items: center; gap: 16px;
    }
    .save-bar span { font-size: 0.85rem; color: #888; }
    .btn-save {
      background: #1a4a1a; color: #4c4; border: 1px solid #4c4; border-radius: 6px;
      padding: 8px 20px; cursor: pointer; font-size: 0.85rem;
    }
    .flagged-count { font-size: 0.85rem; color: #e85; }
    body { padding-bottom: 80px; }
  </style>
</head>
<body>
  <h1>Brief 04 — Review Dashboard</h1>

  <div class="tabs">
    <div class="tab active" onclick="showTab('library')">Clip Library</div>
    <div class="tab" onclick="showTab('combos')">Combo Assembly</div>
  </div>

  <div id="tab-library" class="tab-content active">
    <h1 style="font-size:1rem;color:#888;margin-bottom:16px">All generated clips, grouped by creator. Hover to preview.</h1>
    ${clipSection}
  </div>

  <div id="tab-combos" class="tab-content">
    <h1 style="font-size:1rem;color:#888;margin-bottom:16px">Wave 1 combo sequences. Click ▶ to play in order.</h1>
    ${comboSection}
  </div>

  <div class="save-bar">
    <span class="flagged-count" id="flagged-count">0 clips flagged for regen</span>
    <button class="btn-save" onclick="saveReview()">Save Review → flagged.json</button>
  </div>

  <script>
    const flagged = new Set(JSON.parse(localStorage.getItem('b04_flagged') || '[]'));

    function updateFlaggedCount() {
      document.getElementById('flagged-count').textContent = flagged.size + ' clip' + (flagged.size !== 1 ? 's' : '') + ' flagged for regen';
    }

    function toggleFlag(clipId) {
      if (flagged.has(clipId)) flagged.delete(clipId);
      else flagged.add(clipId);
      localStorage.setItem('b04_flagged', JSON.stringify([...flagged]));
      updateFlaggedCount();
      renderFlags();
    }

    function renderFlags() {
      document.querySelectorAll('.clip-card').forEach(card => {
        const id = card.dataset.clipId;
        card.classList.toggle('flagged', flagged.has(id));
        const keep = card.querySelector('.btn-keep');
        const regen = card.querySelector('.btn-regen');
        if (flagged.has(id)) {
          keep.classList.remove('active');
          regen.classList.add('active');
        } else {
          keep.classList.add('active');
          regen.classList.remove('active');
        }
      });
    }

    function showTab(name) {
      document.querySelectorAll('.tab').forEach((t, i) => {
        const ids = ['library', 'combos'];
        t.classList.toggle('active', ids[i] === name);
      });
      document.querySelectorAll('.tab-content').forEach(tc => {
        tc.classList.toggle('active', tc.id === 'tab-' + name);
      });
    }

    function saveReview() {
      const data = { flagged_clips: [...flagged] };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'flagged.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // Hover-to-play
    document.querySelectorAll('.clip-card video').forEach(v => {
      v.addEventListener('mouseenter', () => v.play().catch(() => {}));
      v.addEventListener('mouseleave', () => { v.pause(); v.currentTime = 0; });
    });

    // Combo playback
    const comboPlayers = {};
    function playCombo(comboId) {
      const section = document.querySelector(\`[data-combo="\${comboId}"]\`).closest('.combo');
      const videos = [...section.querySelectorAll('.seq-item:not(.manual) video')];
      if (!videos.length) return;
      let idx = 0;
      const playNext = () => {
        if (idx >= videos.length) return;
        const v = videos[idx++];
        v.play().then(() => {
          v.onended = playNext;
        }).catch(playNext);
      };
      videos.forEach(v => { v.pause(); v.currentTime = 0; });
      playNext();
    }

    renderFlags();
    updateFlaggedCount();
  </script>
</body>
</html>`;
}

function renderClipCard(clip, stamp) {
  const videoPath = clip.file ? `clips/${clip.clip_id}.mp4?v=${stamp}` : '';
  const statusClass = { done: 'status-done', failed: 'status-failed', pending: 'status-pending', skipped: 'status-failed' }[clip.status] || 'status-pending';
  const statusLabel = { done: '✅ done', failed: '✗ failed', pending: '⏳ pending', skipped: '⏭ skipped', regenerated: '🔄 regenerated' }[clip.status] || clip.status;

  return `
    <div class="clip-card" data-clip-id="${esc(clip.clip_id)}">
      ${videoPath
        ? `<video src="${esc(videoPath)}" muted playsinline loop preload="none"></video>`
        : `<div style="width:100%;aspect-ratio:9/16;background:#111;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:0.6rem;color:#555">${clip.status}</div>`
      }
      <div class="clip-id">${esc(clip.clip_id)}</div>
      <div class="clip-text">${esc(clip.text)}</div>
      <div class="clip-meta">${clip.estimated_seconds}s · used in: ${clip.used_in_combos.join(', ')}</div>
      <div class="clip-actions">
        <button class="btn-keep active" onclick="toggleFlag('${esc(clip.clip_id)}')">✅ Keep</button>
        <button class="btn-regen" onclick="toggleFlag('${esc(clip.clip_id)}')">🔄 Regen</button>
      </div>
      <div class="clip-status ${statusClass}">${statusLabel}</div>
    </div>
  `;
}

function renderSequenceItem(item, stamp) {
  if (item.type === 'manual_insert') {
    return `
      <div class="seq-item manual">
        <div style="padding:20px 0;font-size:0.7rem">📽 ${esc(item.note)}</div>
        <div class="seq-beat">${esc(item.beat)}</div>
      </div>
    `;
  }
  const videoPath = `clips/${esc(item.file)}?v=${stamp}`;
  return `
    <div class="seq-item">
      <video src="${videoPath}" muted playsinline preload="none"></video>
      <div class="seq-beat">${esc(item.beat)}</div>
      <div class="seq-file">${esc(item.file)}</div>
    </div>
  `;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
