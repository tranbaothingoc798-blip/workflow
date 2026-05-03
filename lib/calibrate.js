import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { write, ask } from './stdin.js';

const SEP = '═'.repeat(57);
const VALID = new Set(['3', '4', '5', '6', '7', '8']);

// ── Public entry point ────────────────────────────────────────────────────────
// library     : clip array (mutated in place — sets .duration and .status)
// baseDir     : output/B04 — where durations.lock.json lives (shared across combos)
// opts.recalibrate : ignore lock file entirely
export async function calibrateClips(library, baseDir, opts = {}) {
  const lockPath = path.join(baseDir, 'durations.lock.json');

  let lock = {};
  if (!opts.recalibrate && existsSync(lockPath)) {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  }

  // Apply existing locks
  let lockedCount = 0;
  for (const clip of library) {
    const entry = lock[clip.clip_id];
    if (entry?.status === 'locked') {
      clip.duration = entry.duration;
      clip.status = 'locked';
      lockedCount++;
    } else if (entry?.status === 'needs_resplit') {
      clip.status = 'needs_resplit';
    }
  }

  const queue = library.filter(c => c.status !== 'locked');

  if (lockedCount > 0 || queue.length < library.length) {
    console.log(
      `\nLoaded ${lockedCount} locked durations. ${queue.length} clip${queue.length !== 1 ? 's' : ''} need calibration.`
    );
  }

  if (queue.length === 0) {
    console.log('[B04] All clips already calibrated.\n');
  } else {
    const didQuit = await runLoop(library, queue, lock, lockPath);
    if (didQuit) {
      const remaining = library.filter(c => c.status !== 'locked' && c.status !== 'needs_resplit').length;
      console.log(`\n[B04] Calibration paused. Progress saved to ${lockPath}`);
      if (remaining > 0) {
        console.log(`      ${remaining} clip${remaining !== 1 ? 's' : ''} still need calibration. Re-run to resume.`);
      }
      return { halted: true, reason: 'quit' };
    }
  }

  // Resplit check — whether we just finished or all were pre-locked
  const toResplit = library.filter(c => c.status === 'needs_resplit');
  if (toResplit.length > 0) {
    printResplitHalt(toResplit);
    return { halted: true, reason: 'needs_resplit' };
  }

  return { halted: false };
}

// ── Calibration loop ──────────────────────────────────────────────────────────
async function runLoop(library, queue, lock, lockPath) {
  const total = library.length;
  let idx = 0;
  let quit = false;

  while (idx < queue.length) {
    const clip = queue[idx];
    const globalPos = library.indexOf(clip) + 1;

    printPrompt(clip, globalPos, total);

    const input = await ask('\n> ');

    if (input === '') {
      lockClip(clip, clip.estimated_seconds, lock, lockPath);
      idx++;
    } else if (VALID.has(input)) {
      lockClip(clip, parseInt(input, 10), lock, lockPath);
      idx++;
    } else if (input === 's') {
      idx++;
    } else if (input === 'b') {
      if (idx > 0) {
        idx--;
        const prev = queue[idx];
        if (lock[prev.clip_id]) {
          delete lock[prev.clip_id];
          prev.duration = null;
          prev.status = 'pending';
          saveLock(lock, lockPath);
        }
      } else {
        console.log('\n(Already at first clip.)');
      }
    } else if (input === 'f') {
      flagResplit(clip, lock, lockPath);
      console.log('\n✓ Flagged. Continuing...');
      idx++;
    } else if (input === 'q') {
      saveLock(lock, lockPath);
      quit = true;
      break;
    } else if (/^\d+$/.test(input)) {
      console.log('\nKling 3.0 supports 3-8s only. Try again.');
    } else {
      console.log('\n  [enter]=accept  [3-8]=override  s=skip  b=back  f=flag for resplit  q=quit');
    }
  }

  if (!quit) console.log('\n[B04] ✓ Calibration complete.\n');
  return quit;
}

// ── Per-clip lock ops ─────────────────────────────────────────────────────────
function lockClip(clip, duration, lock, lockPath) {
  clip.duration = duration;
  clip.status = 'locked';
  lock[clip.clip_id] = {
    duration,
    locked_at: new Date().toISOString(),
    status: 'locked',
  };
  saveLock(lock, lockPath);
}

function flagResplit(clip, lock, lockPath) {
  clip.status = 'needs_resplit';
  clip.duration = null;
  lock[clip.clip_id] = {
    duration: null,
    locked_at: new Date().toISOString(),
    status: 'needs_resplit',
  };
  saveLock(lock, lockPath);
}

function saveLock(lock, lockPath) {
  writeFileSync(lockPath, JSON.stringify(lock, null, 2), 'utf8');
}

// ── Display ───────────────────────────────────────────────────────────────────
function printPrompt(clip, pos, total) {
  const words = clip.text.split(/\s+/).filter(Boolean).length;
  write(`\n${SEP}\n`);
  write(`[${pos}/${total}]  ${clip.clip_id}   (creator: ${clip.creator}, beat: ${clip.beat})\n`);
  write(`${SEP}\n`);
  write(`\n  "${clip.text}"\n\n`);
  write(`  Words: ${words}   Auto estimate: ${clip.estimated_seconds}s\n`);
  write(`\n  [enter]=accept  [3-8]=override  s=skip  b=back  f=flag for resplit  q=quit`);
}

function printResplitHalt(clips) {
  console.log(`\n${SEP}`);
  console.log('⚠  RESPLIT REQUIRED');
  console.log(SEP);
  console.log('\nThe following clips were flagged as too long for Kling 3.0 (>8s):\n');

  clips.forEach((clip, i) => {
    const words = clip.text.split(/\s+/).filter(Boolean).length;
    console.log(`  [${i + 1}] ${clip.clip_id}`);
    console.log(`      "${clip.text}"`);
    console.log(`      Source beat: ${formatSource(clip)}`);
    console.log(`      Word count: ${words}\n`);
  });

  console.log(
    'These need to be re-split before Kling can generate them.\n' +
    'Edit the source text in clips_planned.json (split into shorter\n' +
    'sentences at natural breaks) and re-run:\n\n' +
    '  deno run -A workflow.js --resplit\n\n' +
    'Pipeline halted. No Kling jobs fired.'
  );
}

function formatSource(clip) {
  if (clip.beat === 'hook')      return `B4-${clip.variant} (hook)`;
  if (clip.beat === 'cta')       return `B4-${clip.variant} (cta)`;
  if (clip.beat === 'mechanism') return `B4-${clip.variant} (mechanism)`;
  if (clip.beat === 'setup')     return 'master_script_setup';
  if (clip.beat === 'payoff')    return 'master_script_payoff';
  return clip.beat;
}
