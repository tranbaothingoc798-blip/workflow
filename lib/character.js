import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import fetch from 'node-fetch';
import { uploadFilePath } from './upload.js';
import { logSpend, updateSpendStatus } from './spend.js';
import { write, ask } from './stdin.js';
import * as llm from './llm.js';

const FLUX_IMAGE_MODEL    = 'flux-kontext-pro';
const FLUX_CREATE_URL     = 'https://api.kie.ai/api/v1/flux/kontext/generate';
const FLUX_POLL_URL       = 'https://api.kie.ai/api/v1/flux/kontext/record-info';
const CONCURRENCY = 3;
const POLL_MS     = 5_000;
const TIMEOUT_MS  = 5 * 60 * 1_000;
const SEP         = '═'.repeat(57);
const CANDIDATE_COUNT = 5;

const BEAT_POSES = {
  hook:      'Same person, same setting, same wardrobe, same lighting. Pose: direct eye contact with camera, both hands interlaced and resting in front of them, composed and still.',
  setup:     'Same person, same setting, same wardrobe, same lighting. Pose: slight lean forward, one hand open and extended toward camera at mid-chest height, mid-explanation gesture.',
  mechanism: 'Same person, same setting, same wardrobe, same lighting. Pose: both hands raised open at chest height, fingers spread, emphatic but controlled.',
  payoff:    'Same person, same setting, same wardrobe, same lighting. Pose: hands clasped together in front, slight forward lean, resolving expression.',
  cta:       'Same person, same setting, same wardrobe, same lighting. Pose: one hand relaxed at rest, direct eye contact with camera, slight natural smile.',
};

const BEATS = Object.keys(BEAT_POSES);

// ── Main entry point ──────────────────────────────────────────────────────────
// opts:
//   regenCreator  — 'C4': redo one creator (both sub-profiles if podcast), ignore skip logic
//   skipCritique  — true: skip Phase 1.5 entirely
//   maxRegen      — number: max GPT Image 2 retry attempts per failing candidate (default 2)
//   critiqueOnly  — true: skip Phase 1, run Phase 1.5 on existing candidates only
export async function generateCharacterRefs(extracted, briefId, opts = {}) {
  const apiKey = process.env.KIE_API_KEY;
  if (!apiKey) throw new Error('KIE_API_KEY not set in environment');

  const { creators } = extracted;
  if (!creators || Object.keys(creators).length === 0) {
    throw new Error('extracted.json has no creators block');
  }

  const maxRegen = opts.maxRegen ?? 2;
  const refsDir  = `refs/${briefId.toLowerCase()}`;
  mkdirSync(refsDir, { recursive: true });

  // Build flat list of processing slots (one per talking_head, two per podcast creator)
  const slots = buildProcessingSlots(creators, opts, refsDir);

  if (slots.length === 0) {
    console.log('\n[CharGen] All creator refs already exist. Use --regen-character <id> to redo one.\n');
    return;
  }

  // ── Phase 1: AI prompt generation + candidate image generation ───────────────
  const allPrompts = {}; // slotId → string[]

  if (!opts.critiqueOnly) {
    for (const slot of slots) {
      if (opts.noLlm) {
        console.log(`\n[CharGen] Building fallback prompts for ${slot.slotId} (--no-llm)...`);
        allPrompts[slot.slotId] = buildFallbackPrompts(slot.profile, CANDIDATE_COUNT);
      } else {
        console.log(`\n[CharGen] Generating prompts for ${slot.slotId} via Claude...`);
        try {
          allPrompts[slot.slotId] = await llm.generatePrompts(slot.profile, CANDIDATE_COUNT, {
            briefId,
            clipId:  `${slot.slotId}_prompts`,
            apiKey,
          });
        } catch (err) {
          console.error(`[CharGen] ✗ Prompt generation failed for ${slot.slotId}: ${err.message}`);
          console.error(`[CharGen]   Halting — fix API access or pass --no-llm to skip LLM steps.`);
          process.exit(1);
        }
      }
    }

    const promptsPath = `output/${briefId}/character_prompts.json`;
    writeFileSync(promptsPath, JSON.stringify(allPrompts, null, 2), 'utf8');
    console.log(`[CharGen] character_prompts.json written.`);

    for (const slot of slots) {
      const dir = `${refsDir}/candidates/${slot.slotId.toLowerCase()}`;
      mkdirSync(dir, { recursive: true });
      console.log(`\n[CharGen] Generating ${CANDIDATE_COUNT} candidates for ${slot.slotId}...`);
      await generateCandidates(slot.slotId, allPrompts[slot.slotId], dir, briefId, apiKey);
    }
  } else {
    // critiqueOnly — load existing prompts if available
    const promptsPath = `output/${briefId}/character_prompts.json`;
    if (existsSync(promptsPath)) {
      const saved = JSON.parse(readFileSync(promptsPath, 'utf8'));
      for (const slot of slots) {
        allPrompts[slot.slotId] = saved[slot.slotId] ?? [];
      }
    }
  }

  // ── Phase 1.5: Critique + auto-regen ─────────────────────────────────────────
  // Shared semaphore across all concurrent slot processors (kie.ai calls only)
  const sem    = { n: 0 };
  const allStates = {}; // slotId → states[]

  if (!opts.skipCritique) {
    for (const slot of slots) {
      const dir    = `${refsDir}/candidates/${slot.slotId.toLowerCase()}`;
      const prompts = allPrompts[slot.slotId] ?? [];

      // Build initial slot states
      const states = Array.from({ length: CANDIDATE_COUNT }, (_, i) => ({
        index:      i + 1,
        prompt:     prompts[i] ?? '',
        imagePath:  path.join(dir, `${i + 1}.jpg`),
        history:    [],
        regenCount: 0,
        flagged:    false,
      }));

      console.log(`\n[CharGen] Critiquing ${CANDIDATE_COUNT} candidates for ${slot.slotId}...`);

      await Promise.all(states.map(state =>
        processCritiqueSlot(state, slot.slotId, slot.profile, briefId, apiKey, maxRegen, sem)
      ));

      // Save critiques.json
      const critiquesData = Object.fromEntries(states.map(s => [
        String(s.index),
        {
          prompt:      s.history.at(-1)?.prompt ?? s.prompt,
          regen_count: s.regenCount,
          flagged:     s.flagged,
          history:     s.history,
        },
      ]));
      writeFileSync(path.join(dir, 'critiques.json'), JSON.stringify(critiquesData, null, 2), 'utf8');

      allStates[slot.slotId] = states;
    }
  }

  // ── Phase 2: Interactive selection with inline critique summaries ─────────────
  const selectionsPath = `${refsDir}/selections.json`;
  const selections = existsSync(selectionsPath)
    ? JSON.parse(readFileSync(selectionsPath, 'utf8'))
    : {};

  for (const slot of slots) {
    const dir    = `${refsDir}/candidates/${slot.slotId.toLowerCase()}`;
    const states = allStates[slot.slotId] ?? null;
    const label  = slot.role ? `${slot.parentId} (${slot.role})` : slot.slotId;
    const n      = await promptSelection(label, slot.slotId, dir, states);
    selections[slot.slotId] = n;
  }
  writeFileSync(selectionsPath, JSON.stringify(selections, null, 2), 'utf8');

  // ── Phase 3: Beat pose generation ────────────────────────────────────────────
  for (const slot of slots) {
    const selectedIdx  = selections[slot.slotId];
    if (selectedIdx == null) continue;
    const selectedPath = `${refsDir}/candidates/${slot.slotId.toLowerCase()}/${selectedIdx}.jpg`;
    if (!existsSync(selectedPath)) {
      console.error(`[CharGen] ✗ Selected file not found: ${selectedPath} — skipping ${slot.slotId}`);
      continue;
    }
    console.log(`\n[CharGen] Uploading selected candidate for ${slot.slotId}...`);
    const refUrl = await uploadFilePath(selectedPath, apiKey);
    console.log(`[CharGen] → ${refUrl}`);

    console.log(`[CharGen] Generating beat poses for ${slot.slotId}...`);
    await generateBeatPoses(slot.slotId, refUrl, briefId, apiKey, refsDir);
  }

  // ── Phase 4: Write beats.json per parent creator ──────────────────────────────
  // Group completed slots by parentId, then write the appropriate beats.json structure.
  const parentMap = {};
  for (const slot of slots) {
    if (!parentMap[slot.parentId]) parentMap[slot.parentId] = [];
    parentMap[slot.parentId].push(slot);
  }

  for (const [parentId, parentSlots] of Object.entries(parentMap)) {
    if (creators[parentId].format === 'podcast') {
      const hostSlot  = parentSlots.find(s => s.role === 'host');
      const guestSlot = parentSlots.find(s => s.role === 'guest');
      if (hostSlot && guestSlot) {
        buildPodcastBeatsJson(parentId, hostSlot.slotId, guestSlot.slotId, refsDir);
      }
    } else {
      buildBeatsJson(parentId, refsDir);
    }
  }

  console.log('\n[CharGen] ✓ Character references complete.\n');
}

// ── Fallback prompt builder (no LLM) ─────────────────────────────────────────
// Builds n simple prompts directly from the creator spec without an API call.
// Used when --no-llm is set and the kie.ai Claude endpoint is unavailable.
function buildFallbackPrompts(profile, n) {
  const setting = (profile.setting ?? '').split(/\s*·\s*/).map(s => s.trim()).filter(Boolean).join(', ');
  const base = [
    `${profile.label}.`,
    `Age ${profile.age}.`,
    profile.role ? `${profile.role}.` : '',
    profile.tone ? `${profile.tone} demeanor.` : '',
    setting ? `Setting: ${setting}.` : '',
  ].filter(Boolean).join(' ');
  return Array.from({ length: n }, (_, i) => `${base} Portrait, head and shoulders, looking at camera. Variation ${i + 1}.`);
}

// ── Build flat list of processing slots ──────────────────────────────────────
// A "slot" is the unit of processing: one per talking_head creator, two per podcast creator.
// { slotId, parentId, role, profile }
//   slotId   — 'C1' (talking_head) or 'C1-host'/'C1-guest' (podcast)
//   parentId — the key in extracted.creators (always 'C1', 'C2', etc.)
//   role     — null (talking_head) or 'host'/'guest' (podcast)
//   profile  — { label, age, role, tone, setting } sub-profile for LLM calls
function buildProcessingSlots(creators, opts, refsDir = 'refs') {
  const slots   = [];
  const regenId = opts.regenCreator?.toUpperCase() ?? null;

  for (const [id, creatorData] of Object.entries(creators)) {
    // If --regen-character is set, only process the matching parent creator
    if (regenId && regenId !== id) continue;

    if (creatorData.format === 'podcast') {
      // For podcast: two slots unless the combined beats.json already exists
      if (!regenId && existsSync(`${refsDir}/${id.toLowerCase()}-beats.json`)) continue; // both done

      for (const role of ['host', 'guest']) {
        const slotId    = `${id}-${role}`;
        // Individual role beats file used for incremental skip detection
        const beatsFile = `${refsDir}/${id.toLowerCase()}-${role}-beats.json`;
        if (!regenId && existsSync(beatsFile)) continue; // this role already done
        slots.push({ slotId, parentId: id, role, profile: creatorData[role] });
      }
    } else {
      const beatsFile = `${refsDir}/${id.toLowerCase()}-beats.json`;
      if (!regenId && existsSync(beatsFile)) continue;
      slots.push({ slotId: id, parentId: id, role: null, profile: creatorData });
    }
  }

  return slots;
}

// ── Phase 1.5: Per-slot critique loop ─────────────────────────────────────────
// Processes one candidate slot serially; concurrent across slots via shared sem.
async function processCritiqueSlot(state, slotId, profile, briefId, apiKey, maxRegen, sem) {
  if (!existsSync(state.imagePath)) {
    state.history.push({ attempt: 0, prompt: state.prompt, error: 'image not generated' });
    return;
  }

  let currentPrompt = state.prompt;

  for (let attempt = 0; attempt <= maxRegen; attempt++) {
    // Upload current image (fast, not counted against sem)
    let imageUrl;
    try {
      imageUrl = await uploadFilePath(state.imagePath, apiKey);
    } catch (err) {
      state.history.push({ attempt, prompt: currentPrompt, error: `upload: ${err.message}` });
      return;
    }

    // Critique (semaphored — LLM job with polling)
    while (sem.n >= CONCURRENCY) await sleep(500);
    sem.n++;
    let critique;
    try {
      process.stdout.write(`[CharGen] ${slotId} candidate ${state.index} → critique (attempt ${attempt + 1})... `);
      critique = await llm.critiqueImage(imageUrl, profile, {
        briefId,
        clipId:  `${slotId}_candidate_${state.index}_critique_${attempt}`,
        apiKey,
      });
      console.log(critique.overall_pass ? '✓ pass' : '✗ fail');
    } catch (err) {
      console.log(`✗ critique error: ${err.message}`);
      // Treat as pass on critique error — don't block pipeline on LLM failures
      state.history.push({ attempt, prompt: currentPrompt, error: err.message });
      return;
    } finally {
      sem.n--;
    }

    state.history.push({ attempt, prompt: currentPrompt, critique });

    if (critique.overall_pass) return;
    if (attempt === maxRegen) { state.flagged = true; return; }

    // Use suggested revision from critique, or fall back to reviseImagePrompt
    let revisedPrompt = critique.suggested_prompt_revision;
    if (!revisedPrompt) {
      while (sem.n >= CONCURRENCY) await sleep(500);
      sem.n++;
      try {
        revisedPrompt = await llm.reviseImagePrompt(currentPrompt, critique, {
          briefId,
          clipId:  `${slotId}_candidate_${state.index}_revise_${attempt}`,
          apiKey,
        });
      } catch (err) {
        revisedPrompt = currentPrompt;
      } finally {
        sem.n--;
      }
    }
    currentPrompt = revisedPrompt;
    state.regenCount++;

    // Regen image (semaphored — GPT Image 2 job with polling)
    while (sem.n >= CONCURRENCY) await sleep(500);
    sem.n++;
    process.stdout.write(`[CharGen] ${slotId} candidate ${state.index} → regen ${state.regenCount}... `);
    let regenResult;
    try {
      regenResult = await fireImageJob({
        prompt:   revisedPrompt,
        imageUrl: null,
        briefId,
        clipId:  `${slotId}_candidate_${state.index}_r${state.regenCount}`,
        comboId: 'chargen',
        apiKey,
      });
    } finally {
      sem.n--;
    }

    if (regenResult.status === 'done') {
      try {
        await downloadFile(regenResult.url, state.imagePath);
        console.log('✓');
      } catch (err) {
        console.log(`✗ download: ${err.message}`);
        state.flagged = true;
        return;
      }
    } else {
      console.log(`✗ ${regenResult.error}`);
      state.flagged = true;
      return;
    }
  }
}

// ── Candidate generation ──────────────────────────────────────────────────────
async function generateCandidates(slotId, prompts, dir, briefId, apiKey) {
  const tasks = prompts.map((prompt, i) => ({ prompt, index: i + 1 }));
  let active = 0;

  async function drain() {
    for (const { prompt, index } of tasks) {
      while (active >= CONCURRENCY) await sleep(1000);
      active++;
      (async () => {
        const destFile = path.join(dir, `${index}.jpg`);
        process.stdout.write(`[CharGen] ${slotId} candidate ${index} → firing... `);
        const result = await fireImageJob({
          prompt,
          imageUrl: null,
          briefId,
          clipId:  `${slotId}_candidate_${index}`,
          comboId: 'chargen',
          apiKey,
        });
        if (result.status === 'done') {
          try {
            await downloadFile(result.url, destFile);
            console.log('✓');
          } catch (err) {
            console.log(`✗ download: ${err.message}`);
          }
        } else {
          console.log(`✗ ${result.error}`);
        }
      })().catch(() => {}).finally(() => { active--; });
    }
    while (active > 0) await sleep(1000);
  }

  await drain();
}

// ── Beat pose generation ──────────────────────────────────────────────────────
// slotId drives the output filename: <refsDir>/<slotId.lower>-<beat>.jpg
async function generateBeatPoses(slotId, refUrl, briefId, apiKey, refsDir = 'refs') {
  let active = 0;

  async function drain() {
    for (const beat of BEATS) {
      while (active >= CONCURRENCY) await sleep(1000);
      active++;
      (async () => {
        const prompt   = BEAT_POSES[beat];
        const destFile = `${refsDir}/${slotId.toLowerCase()}-${beat}.jpg`;
        process.stdout.write(`[CharGen] ${slotId} ${beat} → firing... `);
        const result = await fireImageJob({
          prompt,
          imageUrl: refUrl,
          briefId,
          clipId:  `${slotId}_${beat}`,
          comboId: 'chargen',
          apiKey,
        });
        if (result.status === 'done') {
          try {
            await downloadFile(result.url, destFile);
            console.log('✓');
          } catch (err) {
            console.log(`✗ download: ${err.message}`);
          }
        } else {
          console.log(`✗ ${result.error}`);
        }
      })().catch(() => {}).finally(() => { active--; });
    }
    while (active > 0) await sleep(1000);
  }

  await drain();
}

// ── Fire + poll + spend log (Flux Kontext image) ──────────────────────────────
async function fireImageJob({ prompt, imageUrl, briefId, clipId, comboId, apiKey }) {
  let taskId;
  try {
    taskId = await createFluxTask(prompt, imageUrl, apiKey);
  } catch (err) {
    return { status: 'failed', error: err.message };
  }

  logSpend({
    brief_id: briefId,
    combo_id: comboId,
    clip_id:  clipId,
    model:    FLUX_IMAGE_MODEL,
    mode:     imageUrl ? 'edit' : 'gen',
    duration: 1,
    task_id:  taskId,
    status:   'pending',
  });

  const deadline = Date.now() + TIMEOUT_MS;

  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const data = await pollFluxTask(taskId, apiKey);

    // successFlag: 0=generating, 1=success, 2=create_failed, 3=generate_failed
    const flag = data?.successFlag;
    if (flag === 1) {
      const url = data?.response?.resultImageUrl ?? data?.resultImageUrl;
      if (!url) {
        updateSpendStatus(taskId, 'failed');
        return { status: 'failed', error: 'no image URL in response', taskId };
      }
      updateSpendStatus(taskId, 'done');
      return { status: 'done', url, taskId };
    }
    if (flag === 2 || flag === 3) {
      const msg = data?.errorMessage ?? data?.errorCode ?? 'generation failed';
      updateSpendStatus(taskId, 'failed');
      return { status: 'failed', error: msg, taskId };
    }
    // flag === 0 or undefined → still generating, keep polling
  }

  updateSpendStatus(taskId, 'failed');
  return { status: 'failed', error: 'timeout after 5 minutes', taskId };
}

// ── Interactive selection ─────────────────────────────────────────────────────
// displayLabel: human-readable label shown in terminal (e.g. "C1 (host)")
// slotId: key used for selections.json
// states: array of slot state objects from Phase 1.5 (null if critique was skipped)
async function promptSelection(displayLabel, slotId, dir, states) {
  write(`\n${SEP}\n`);
  write(`Select your preferred image for ${displayLabel} (1–${CANDIDATE_COUNT}):\n`);
  write(`${SEP}\n`);
  write(`Open this folder to review: ${path.resolve(dir)}\n\n`);

  // Print per-candidate critique summaries if available
  if (states) {
    for (const state of states) {
      const summary = formatCritiqueSummary(state);
      write(`  ${state.index}. ${summary}\n`);
    }
    write('\n');
  }

  while (true) {
    const input = await ask('> ');
    const n = parseInt(input, 10);
    if (!Number.isInteger(n) || n < 1 || n > CANDIDATE_COUNT) {
      write(`Enter a number between 1 and ${CANDIDATE_COUNT}.\n`);
      continue;
    }
    const file = path.join(dir, `${n}.jpg`);
    if (!existsSync(file)) {
      write(`${n}.jpg was not generated (job may have failed). Choose another.\n`);
      continue;
    }
    write(`✓ ${displayLabel} → candidate ${n} selected.\n`);
    return n;
  }
}

// ── Critique summary formatter ────────────────────────────────────────────────
function formatCritiqueSummary(state) {
  const last = state.history.at(-1);

  if (!last) return '(not generated)';
  if (last.error && !last.critique) return `✗ error: ${last.error}`;

  const critique = last.critique;
  if (!critique) return '(no critique)';

  const parts = [];

  for (const item of critique.brief_match ?? []) {
    const icon = item.status === 'met' ? '✓' : item.status === 'partial' ? '⚠' : '✗';
    parts.push(`${icon} ${item.spec_point}`);
  }

  for (const flag of critique.compliance_flags ?? []) {
    parts.push(`⚠ ${flag.issue}`);
  }

  if (state.flagged) {
    parts.push(`[REGEN FAILED ${state.regenCount}x]`);
  }

  return parts.length ? parts.join('  ') : (critique.overall_pass ? '✓ pass' : '✗ fail');
}

// ── Build <refsDir>/<creator>-beats.json (talking_head) ──────────────────────
function buildBeatsJson(creatorId, refsDir = 'refs') {
  const lower   = creatorId.toLowerCase();
  const beats   = Object.fromEntries(BEATS.map(beat => [beat, `./${refsDir}/${lower}-${beat}.jpg`]));
  const outPath = `${refsDir}/${lower}-beats.json`;
  writeFileSync(outPath, JSON.stringify(beats, null, 2), 'utf8');
  console.log(`[CharGen] Written ${outPath}`);
}

// ── Build <refsDir>/<creator>-beats.json (podcast) ───────────────────────────
// Writes three files:
//   <refsDir>/<parentId>-host-beats.json  — incremental tracking for host slot
//   <refsDir>/<parentId>-guest-beats.json — incremental tracking for guest slot
//   <refsDir>/<parentId>-beats.json       — combined { host:{...}, guest:{...} } read by generate.js
function buildPodcastBeatsJson(parentId, hostSlotId, guestSlotId, refsDir = 'refs') {
  const lower     = parentId.toLowerCase();
  const hostBeats = Object.fromEntries(BEATS.map(b => [b, `./${refsDir}/${hostSlotId.toLowerCase()}-${b}.jpg`]));
  const guestBeats= Object.fromEntries(BEATS.map(b => [b, `./${refsDir}/${guestSlotId.toLowerCase()}-${b}.jpg`]));

  writeFileSync(`${refsDir}/${lower}-host-beats.json`,  JSON.stringify(hostBeats,  null, 2), 'utf8');
  writeFileSync(`${refsDir}/${lower}-guest-beats.json`, JSON.stringify(guestBeats, null, 2), 'utf8');

  const combined = { host: hostBeats, guest: guestBeats };
  const outPath  = `${refsDir}/${lower}-beats.json`;
  writeFileSync(outPath, JSON.stringify(combined, null, 2), 'utf8');
  console.log(`[CharGen] Written ${outPath} (podcast format)`);
}

// ── API calls (Flux Kontext image) ────────────────────────────────────────────
async function createFluxTask(prompt, imageUrl, apiKey) {
  const body = {
    model:       FLUX_IMAGE_MODEL,
    prompt,
    aspectRatio: '9:16',
  };
  if (imageUrl) body.inputImage = imageUrl;

  const res = await fetch(FLUX_CREATE_URL, {
    method:  'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });

  if (!res.ok) { const t = await res.text(); throw new Error(`${res.status}: ${t}`); }
  const json   = await res.json();
  const taskId = json?.data?.taskId ?? json?.data?.task_id ?? json?.taskId;
  if (!taskId) throw new Error(`No taskId in response: ${JSON.stringify(json)}`);
  return taskId;
}

async function pollFluxTask(taskId, apiKey) {
  const url = `${FLUX_POLL_URL}?taskId=${encodeURIComponent(taskId)}`;
  const res  = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data ?? null;
}

async function downloadFile(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  await pipeline(res.body, createWriteStream(dest));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
