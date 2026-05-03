import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import fetch from 'node-fetch';
import { uploadFilePath } from './upload.js';
import { logSpend, updateSpendStatus } from './spend.js';

export const PHONETIC_SUBSTITUTIONS = {
  'Nalena': 'Nah-lee-nah',
};

const CREATE_URL  = 'https://api.kie.ai/api/v1/jobs/createTask';
const POLL_URL    = 'https://api.kie.ai/api/v1/jobs/recordInfo';
const CONCURRENCY = 3;
const POLL_MS     = 5_000;
const TIMEOUT_MS  = 4 * 60 * 1_000;

export const KLING_MODEL = 'kling-3.0/video';
export const KLING_MODE  = 'std';

// ── Public: bulk generation (CLI) ─────────────────────────────────────────────
// generateClips(library, creatorPaths, refUrlCache, outputDir, creatorProfiles?)
//   creatorPaths    — { C1: './refs/c1.jpg', ... }   (optional; beats.json takes precedence)
//   refUrlCache     — { filePath: url }  (mutated; caller re-saves refs.json)
//   creatorProfiles — extracted.creators  (optional; enables podcast prompt + dual-ref for podcast)
// Returns { updated: library[], cache: refUrlCache }
export async function generateClips(library, creatorPaths, refUrlCache, outputDir, creatorProfiles = {}) {
  const apiKey = process.env.KIE_API_KEY;
  if (!apiKey) throw new Error('KIE_API_KEY not set in environment');

  const clipsDir = path.join(outputDir, 'clips');
  mkdirSync(clipsDir, { recursive: true });

  const { brief_id, combo_id } = parseOutputDir(outputDir);
  const refsDir = `./refs/${brief_id.toLowerCase()}`;

  for (const clip of library) {
    if (clip.status === 'needs_resplit') {
      console.log(`[B04] ${clip.clip_id} skipped — needs calibration`);
    } else if (clip.duration == null) {
      console.log(`[B04] ${clip.clip_id} skipped — no locked duration`);
    }
  }

  const pending = library.filter(
    c => c.status !== 'needs_resplit'
      && c.status !== 'done'
      && c.status !== 'regenerated'
      && c.status !== 'skipped'
      && c.duration != null
  );

  await preloadRefs(pending, creatorPaths, refUrlCache, apiKey, refsDir);

  const updated = library.map(c => ({ ...c }));
  const byId    = Object.fromEntries(updated.map(c => [c.clip_id, c]));
  let active = 0;

  async function drain() {
    for (const clip of pending) {
      while (active >= CONCURRENCY) await sleep(1000);
      active++;
      processClip(clip, creatorPaths, refUrlCache, clipsDir, apiKey, byId, { brief_id, combo_id }, creatorProfiles, refsDir)
        .catch(() => {})
        .finally(() => { active--; });
    }
    while (active > 0) await sleep(1000);
  }

  await drain();
  return { updated, cache: refUrlCache };
}

// ── Public: single-clip fire + poll (CLI drain + server regen) ────────────────
// onProgress({ status: 'fired'|'polling', taskId?, elapsed_seconds? })
// Returns { status, taskId, prompt, refFilename, elapsed, error? }
export async function fireSingleClip({ clip, refUrl, secondaryRefUrl, refFilename, clipsDir, apiKey, creatorProfile, onProgress }) {
  const prompt = (creatorProfile?.format === 'podcast')
    ? buildPodcastPrompt(clip, creatorProfile)
    : buildPrompt(clip.text);
  const startMs = Date.now();

  let taskId;
  try {
    taskId = await createTask(clip, prompt, refUrl, apiKey, secondaryRefUrl ?? null);
  } catch (err) {
    return { status: 'failed', taskId: null, error: err.message, prompt, refFilename, elapsed: 0 };
  }

  onProgress?.({ status: 'fired', taskId, prompt, refFilename });

  const deadline = startMs + TIMEOUT_MS;
  let videoUrl;

  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const info    = await pollTask(taskId, apiKey);
    const state   = info.state ?? info.status ?? '';
    const elapsed = Math.round((Date.now() - startMs) / 1000);

    onProgress?.({ status: 'polling', taskId, elapsed_seconds: elapsed });

    if (state === 'success' || state === 'succeed' || state === 'completed') {
      const rj = info.resultJson ? JSON.parse(info.resultJson) : null;
      videoUrl = rj?.resultUrls?.[0] ?? info.video_url ?? info.output?.video_url;
      break;
    }
    if (state === 'failed' || state === 'fail' || state === 'error') {
      const msg = info.failMsg ?? info.error ?? info.message ?? 'unknown error';
      return { status: 'failed', taskId, error: msg, prompt, refFilename, elapsed };
    }
  }

  if (!videoUrl) {
    const elapsed = Math.round((Date.now() - startMs) / 1000);
    return { status: 'failed', taskId, error: 'timeout after 4 minutes', prompt, refFilename, elapsed };
  }

  const destFile = path.join(clipsDir, `${clip.clip_id}.mp4`);
  try {
    await downloadFile(videoUrl, destFile);
  } catch (err) {
    const elapsed = Math.round((Date.now() - startMs) / 1000);
    return { status: 'failed', taskId, error: `download: ${err.message}`, prompt, refFilename, elapsed };
  }

  const elapsed = Math.round((Date.now() - startMs) / 1000);
  return { status: 'done', taskId, prompt, refFilename, elapsed };
}

// ── Per-beat ref resolution (also used by server) ─────────────────────────────
// refsDir: brief-scoped ref directory, e.g. './refs/b01' (defaults to './refs' for legacy).
// All ref file paths are resolved relative to refsDir so B01 and B04 images never collide.

const _beatsJsonCache = {};

function loadBeatsJson(creatorLower, refsDir = './refs') {
  const cacheKey = `${refsDir}::${creatorLower}`;
  if (cacheKey in _beatsJsonCache) return _beatsJsonCache[cacheKey];
  const p = `${refsDir}/${creatorLower}-beats.json`;
  _beatsJsonCache[cacheKey] = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  return _beatsJsonCache[cacheKey];
}

// Returns true if the beats.json is the podcast nested structure { host:{...}, guest:{...} }
function isPodcastBeats(beats) {
  return beats != null && typeof beats.host === 'object' && typeof beats.guest === 'object';
}

// Primary ref: for podcast, host is primary on hook/cta, guest is primary on all others.
// refsDir defaults to './refs' so callers that don't supply it (e.g. server) still work.
export function resolveFilePath(clip, creatorPaths, refsDir = './refs') {
  const beats = loadBeatsJson(clip.creator.toLowerCase(), refsDir);
  if (beats && isPodcastBeats(beats)) {
    const useHost = clip.beat === 'hook' || clip.beat === 'cta';
    return (useHost ? beats.host : beats.guest)?.[clip.beat] ?? null;
  }
  return beats?.[clip.beat] ?? creatorPaths[clip.creator] ?? null;
}

// Secondary ref for podcast clips (the non-primary character).
// Returns null for talking_head clips.
export function resolveSecondaryFilePath(clip, refsDir = './refs') {
  const beats = loadBeatsJson(clip.creator.toLowerCase(), refsDir);
  if (!beats || !isPodcastBeats(beats)) return null;
  const useHost = clip.beat === 'hook' || clip.beat === 'cta';
  return (useHost ? beats.guest : beats.host)?.[clip.beat] ?? null;
}

async function preloadRefs(pending, creatorPaths, refUrlCache, apiKey, refsDir) {
  const needed = new Set();
  for (const clip of pending) {
    const fp  = resolveFilePath(clip, creatorPaths, refsDir);
    if (fp  && !refUrlCache[fp])  needed.add(fp);
    const sfp = resolveSecondaryFilePath(clip, refsDir);
    if (sfp && !refUrlCache[sfp]) needed.add(sfp);
  }
  for (const fp of needed) {
    console.log(`[B04] Uploading ref: ${path.basename(fp)}`);
    refUrlCache[fp] = await uploadFilePath(fp, apiKey);
    console.log(`[B04] → ${refUrlCache[fp]}`);
  }
}

// ── Prompt builders (exported for server) ────────────────────────────────────

export function buildPrompt(text) {
  let t = text;
  for (const [word, phonetic] of Object.entries(PHONETIC_SUBSTITUTIONS)) {
    t = t.replaceAll(word, phonetic);
  }
  return `realistic arm movements, the woman says exactly with direct clear energy: "${t}"`;
}

// Podcast prompt: two-character scene.
// Primary character (host for hook/cta, guest for setup/mechanism/payoff) is listed first
// so the primary ref image aligns with the first character description.
// speaker comes from clip.speaker; defaults to 'host' for cta, 'guest' for everything else.
export function buildPodcastPrompt(clip, creatorProfile) {
  const { host, guest } = creatorProfile;
  const hostDesc  = `${host.label}, ${host.age}, ${host.role}, ${host.tone}`;
  const guestDesc = `${guest.label}, ${guest.age}, ${guest.role}, ${guest.tone}`;

  // Determine speaker (who delivers the line)
  const speaker = clip.speaker ?? (clip.beat === 'cta' ? 'host' : 'guest');
  const speakerLabel = speaker === 'host' ? host.label : guest.label;

  let t = clip.text;
  for (const [word, phonetic] of Object.entries(PHONETIC_SUBSTITUTIONS)) {
    t = t.replaceAll(word, phonetic);
  }

  return `Two people seated in a podcast studio setting. ${hostDesc}. ${guestDesc}. ${speakerLabel} says exactly with calm authority: "${t}"`;
}

// ── Internal CLI per-clip processing ─────────────────────────────────────────

async function processClip(clip, creatorPaths, refUrlCache, clipsDir, apiKey, byId, { brief_id, combo_id }, creatorProfiles, refsDir = './refs') {
  const entry         = byId[clip.clip_id];
  const filePath      = resolveFilePath(clip, creatorPaths, refsDir);
  const secondaryPath = resolveSecondaryFilePath(clip, refsDir);
  const refUrl        = filePath      ? refUrlCache[filePath]      : null;
  const secondaryRefUrl = secondaryPath ? refUrlCache[secondaryPath] : null;
  const refFilename   = filePath      ? path.basename(filePath)    : null;

  if (!refUrl) {
    console.log(`[B04] ${clip.clip_id} → SKIP (no ref image for ${clip.creator})`);
    entry.status = 'skipped';
    entry.error  = `No reference image URL for creator ${clip.creator}`;
    return;
  }

  const creatorProfile = creatorProfiles?.[clip.creator];
  const isPodcast      = creatorProfile?.format === 'podcast';

  process.stdout.write(`[B04] ${clip.clip_id} → ref: ${refFilename} → firing... `);

  const result = await fireSingleClip({
    clip, refUrl, secondaryRefUrl, refFilename, clipsDir, apiKey,
    creatorProfile: isPodcast ? creatorProfile : null,
    onProgress: ({ status, taskId }) => {
      if (status === 'fired' && taskId) {
        logSpend({
          brief_id, combo_id,
          clip_id:  clip.clip_id,
          model:    KLING_MODEL,
          mode:     KLING_MODE,
          duration: clip.duration ?? clip.estimated_seconds,
          task_id:  taskId,
          status:   'pending',
          notes:    isPodcast ? 'format=podcast' : undefined,
        });
        entry.kie_task_id = taskId;
      }
    },
  });

  // Persist prompt + ref visibility fields
  entry.kling_prompt   = result.prompt;
  entry.ref_image_used = result.refFilename;
  if (result.taskId) entry.kie_task_id = result.taskId;

  if (result.status === 'done') {
    console.log(`✓ done (${result.elapsed}s)`);
    entry.status = 'done';
    entry.file   = `clips/${clip.clip_id}.mp4`;
    if (result.taskId) updateSpendStatus(result.taskId, 'done');
  } else {
    console.log(`✗ ${result.error}`);
    entry.status = 'failed';
    entry.error  = result.error;
    if (result.taskId) updateSpendStatus(result.taskId, 'failed');
  }
}

// ── Low-level API calls ───────────────────────────────────────────────────────

async function createTask(clip, prompt, imageUrl, apiKey, secondaryImageUrl = null) {
  // Podcast clips pass two reference images: primary (speaking character) first
  const imageUrls = secondaryImageUrl ? [imageUrl, secondaryImageUrl] : [imageUrl];
  const res = await fetch(CREATE_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: KLING_MODEL,
      input: {
        prompt,
        image_urls:   imageUrls,
        duration:     clip.duration ?? clip.estimated_seconds,
        aspect_ratio: '9:16',
        mode:         KLING_MODE,
        multi_shots:  false,
        sound:        true,
      },
    }),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`${res.status}: ${t}`); }
  const json   = await res.json();
  const taskId = json?.data?.taskId ?? json?.data?.task_id ?? json?.taskId ?? json?.task_id ?? json?.id;
  if (!taskId) throw new Error(`No task_id in response: ${JSON.stringify(json)}`);
  return taskId;
}

async function pollTask(taskId, apiKey) {
  const url = `${POLL_URL}?taskId=${encodeURIComponent(taskId)}`;
  const res  = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) return { status: 'polling_error' };
  const json = await res.json();
  return json?.data ?? json;
}

async function downloadFile(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  await pipeline(res.body, createWriteStream(dest));
}

function parseOutputDir(outputDir) {
  const parts = path.normalize(outputDir).split(path.sep).filter(Boolean);
  return { brief_id: parts[1] ?? 'unknown', combo_id: parts[2] ?? '' };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
