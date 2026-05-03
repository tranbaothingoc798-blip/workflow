import fetch from 'node-fetch';
import { logSpend, updateSpendRecord } from './spend.js';

export const CLAUDE_MODEL = 'claude-opus-4-6';

const CREATE_URL = 'https://api.kie.ai/api/v1/jobs/createTask';
const POLL_URL   = 'https://api.kie.ai/api/v1/jobs/recordInfo';
const POLL_MS    = 5_000;
const TIMEOUT_MS = 5 * 60 * 1_000;

// ── System prompts ─────────────────────────────────────────────────────────────
// Both prompts enforce the zero-interpretation rule: output is derived only from
// what is explicitly written in the creator spec from extracted.json.

const GENERATE_PROMPTS_SYSTEM = `You generate image prompts for a portrait image generator.
Your sole input is a creator spec extracted verbatim from a production brief.

RULES — never deviate:
1. Use ONLY the exact values present in these fields: label, age, role, tone, setting.
2. Do NOT add: lighting, camera angle, lens, depth of field, mood, ethnicity, skin tone, hair colour, body type, gender, pronouns, makeup, or clothing details unless they are explicitly written in the spec.
3. Do NOT paraphrase or interpret the spec. Quote values directly.
4. Variations come from sentence structure and attribute ordering only — never by adding new elements.
5. Each prompt is a single paragraph of plain descriptive text. No markdown, no surrounding quotes.
6. Return a JSON array of exactly the requested number of strings. No prose, no explanation, no wrapper object.`;

const CRITIQUE_SYSTEM = `You critique AI-generated portrait images against a creator spec from a production brief.

RULES — never deviate:
1. Evaluate ONLY the spec points explicitly listed in the provided spec. Do not introduce criteria not in the spec.
2. Do NOT evaluate: lighting quality, composition, camera angle, colour grading, bokeh, image sharpness, or any element absent from the spec.
3. Flag any readable text on branded items, medication packaging, labels, or product names — these risk failing Meta regulated-category ad review.
4. Do NOT return a score, rating, or numeric quality assessment. Concrete, specific observations only.
5. Return valid JSON matching the schema exactly. No prose before or after. No markdown wrapper.

Response schema (return this exact structure):
{
  "brief_match": [{ "spec_point": string, "status": "met" | "partial" | "not_met", "note": string }],
  "compliance_flags": [{ "issue": string, "severity": "high" | "medium" | "low" }],
  "overall_pass": boolean,
  "suggested_prompt_revision": string | null
}

overall_pass = true ONLY when every brief_match entry is "met" AND there are no compliance_flags with severity "high".
If overall_pass is false, suggested_prompt_revision MUST be a complete, self-contained image prompt that directly fixes the failures. It must contain ONLY attributes from the provided spec — no invented details.`;

const REVISE_SYSTEM = `You rewrite an image generation prompt to fix specific critique failures.

RULES — never deviate:
1. The revised prompt may contain ONLY attributes present in the original prompt or explicitly named in the critique failure notes.
2. Do NOT add: lighting, camera angle, ethnicity, hair colour, body type, gender, or any attribute not already in the original prompt.
3. Address each specific failure directly — e.g. if text was readable on packaging, add "blank label, no visible text".
4. Return only the revised prompt string. No explanation, no JSON wrapper, no markdown.`;

// ── Public API ─────────────────────────────────────────────────────────────────

// generatePrompts(creatorSpec, n, { briefId, clipId, apiKey })
// Returns: string[] of n GPT Image 2 prompts built verbatim from the spec.
export async function generatePrompts(creatorSpec, n, { briefId, clipId, apiKey }) {
  const specText = formatSpec(creatorSpec);
  const userMsg  = `Creator spec:\n${specText}\n\nGenerate ${n} image prompt variations.`;

  const { text, inputTokens, outputTokens, taskId } = await fireClaudeJob({
    system:    GENERATE_PROMPTS_SYSTEM,
    messages:  [{ role: 'user', content: userMsg }],
    maxTokens: 1024,
    briefId,
    clipId,
    mode:      'prompt-gen',
    apiKey,
  });

  try {
    return extractArray(text, n);
  } catch (err) {
    throw new Error(`generatePrompts parse error (${inputTokens}in/${outputTokens}out): ${err.message}`);
  }
}

// critiqueImage(imageUrl, creatorSpec, { briefId, clipId, apiKey })
// Returns: critique object { brief_match, compliance_flags, overall_pass, suggested_prompt_revision }
export async function critiqueImage(imageUrl, creatorSpec, { briefId, clipId, apiKey }) {
  const specText = formatSpec(creatorSpec);
  const userContent = [
    { type: 'image', source: { type: 'url', url: imageUrl } },
    {
      type: 'text',
      text: `Critique this image against the following creator spec:\n\n${specText}\n\nCheck each spec field as a separate brief_match entry. Flag any readable text visible on any object in the scene.`,
    },
  ];

  const { text, inputTokens, outputTokens, taskId } = await fireClaudeJob({
    system:    CRITIQUE_SYSTEM,
    messages:  [{ role: 'user', content: userContent }],
    maxTokens: 2048,
    briefId,
    clipId,
    mode:      'critique',
    apiKey,
  });

  try {
    return extractJSON(text);
  } catch (err) {
    throw new Error(`critiqueImage parse error (${inputTokens}in/${outputTokens}out): ${err.message}`);
  }
}

// reviseImagePrompt(originalPrompt, critique, { briefId, clipId, apiKey })
// Returns: revised prompt string.
export async function reviseImagePrompt(originalPrompt, critique, { briefId, clipId, apiKey }) {
  const failures = [
    ...(critique.brief_match ?? [])
      .filter(b => b.status !== 'met')
      .map(b => `• Brief mismatch — ${b.spec_point}: ${b.note}`),
    ...(critique.compliance_flags ?? [])
      .map(f => `• Compliance (${f.severity}): ${f.issue}`),
  ].join('\n');

  const userMsg = `Original prompt:\n${originalPrompt}\n\nFailures to fix:\n${failures}\n\nWrite the revised prompt.`;

  const { text } = await fireClaudeJob({
    system:    REVISE_SYSTEM,
    messages:  [{ role: 'user', content: userMsg }],
    maxTokens: 512,
    briefId,
    clipId,
    mode:      'prompt-revise',
    apiKey,
  });

  return text.trim();
}

// ── Internal: fire + poll + spend log ─────────────────────────────────────────
async function fireClaudeJob({ system, messages, maxTokens, briefId, clipId, mode, apiKey }) {
  let taskId;
  try {
    taskId = await createClaudeTask({ system, messages, maxTokens, apiKey });
  } catch (err) {
    throw new Error(`Claude job creation failed: ${err.message}`);
  }

  // Log with cost=0 upfront; updated with real cost when job completes
  logSpend({
    brief_id: briefId,
    combo_id: 'llm',
    clip_id:  clipId,
    model:    CLAUDE_MODEL,
    mode,
    duration: 0,
    task_id:  taskId,
    status:   'pending',
  });

  const deadline = Date.now() + TIMEOUT_MS;

  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const info  = await pollTask(taskId, apiKey);
    const state = info.state ?? info.status ?? '';

    if (state === 'success' || state === 'succeed' || state === 'completed') {
      let text = '', inputTokens = 0, outputTokens = 0;
      try {
        ({ text, inputTokens, outputTokens } = parseClaudeResult(info));
      } catch (err) {
        updateSpendRecord(taskId, { status: 'failed' });
        throw new Error(`Claude result parse failed: ${err.message}`);
      }

      const cost  = calcCost(inputTokens, outputTokens);
      const notes = `in=${inputTokens};out=${outputTokens}`;
      updateSpendRecord(taskId, { status: 'done', cost: cost.toFixed(6), notes });

      return { text, inputTokens, outputTokens, taskId };
    }

    if (state === 'failed' || state === 'fail' || state === 'error') {
      const msg = info.failMsg ?? info.error ?? info.message ?? 'unknown error';
      updateSpendRecord(taskId, { status: 'failed' });
      throw new Error(`Claude job failed: ${msg}`);
    }
  }

  updateSpendRecord(taskId, { status: 'failed' });
  throw new Error('Claude job timed out after 5 minutes');
}

// ── API calls ──────────────────────────────────────────────────────────────────
async function createClaudeTask({ system, messages, maxTokens, apiKey }) {
  const MAX_ATTEMPTS = 4;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      const delay = (attempt - 1) * 3_000; // 3s, 6s, 9s
      console.log(`[llm] Retrying task creation (attempt ${attempt}/${MAX_ATTEMPTS}) in ${delay / 1000}s...`);
      await sleep(delay);
    }
    let res;
    try {
      res = await fetch(CREATE_URL, {
        method:  'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          model: CLAUDE_MODEL,
          input: { system, messages, max_tokens: maxTokens },
        }),
      });
    } catch (err) {
      lastErr = err;
      continue;
    }
    const body = await res.text();
    if (!res.ok) {
      lastErr = new Error(`${res.status}: ${body}`);
      // Only retry on 5xx server errors
      if (res.status < 500) throw lastErr;
      continue;
    }
    let json;
    try { json = JSON.parse(body); } catch (e) { throw new Error(`Non-JSON response: ${body.slice(0, 200)}`); }
    const taskId = json?.data?.taskId ?? json?.data?.task_id ?? json?.taskId ?? json?.task_id ?? json?.id;
    if (!taskId) {
      lastErr = new Error(`No task_id in response: ${JSON.stringify(json)}`);
      // Retry on server-side null data (often transient)
      if (json?.code >= 500 || json?.code == null) continue;
      throw lastErr;
    }
    return taskId;
  }
  throw lastErr ?? new Error('createClaudeTask failed after retries');
}

async function pollTask(taskId, apiKey) {
  const url = `${POLL_URL}?taskId=${encodeURIComponent(taskId)}`;
  const res  = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) return { status: 'polling_error' };
  const json = await res.json();
  return json?.data ?? json;
}

// ── Result parsing ─────────────────────────────────────────────────────────────
function parseClaudeResult(info) {
  const rj = info.resultJson ? JSON.parse(info.resultJson) : info;

  // Extract text from Anthropic-style content block array or flat fields
  let text = '';
  if (Array.isArray(rj.content)) {
    text = rj.content.filter(b => b.type === 'text').map(b => b.text).join('');
  } else if (typeof rj.content === 'string') {
    text = rj.content;
  } else if (typeof rj.text === 'string') {
    text = rj.text;
  } else if (typeof rj.output === 'string') {
    text = rj.output;
  }

  // Extract token usage
  const usage       = rj.usage ?? rj.input_usage ?? {};
  const inputTokens  = usage.input_tokens  ?? usage.prompt_tokens     ?? 0;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens  ?? 0;

  if (!text) throw new Error(`No text in response: ${JSON.stringify(rj).slice(0, 200)}`);
  return { text, inputTokens, outputTokens };
}

function extractJSON(text) {
  const t = text.trim();
  try { return JSON.parse(t); } catch {}

  const fence = t.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }

  const obj = t.match(/\{[\s\S]+\}/);
  if (obj)   { try { return JSON.parse(obj[0]);  } catch {} }

  throw new Error(`Cannot parse JSON from: ${t.slice(0, 200)}`);
}

function extractArray(text, expected) {
  const t = text.trim();
  try { const r = JSON.parse(t); if (Array.isArray(r)) return r; } catch {}

  const fence = t.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fence) { try { const r = JSON.parse(fence[1]); if (Array.isArray(r)) return r; } catch {} }

  const arr = t.match(/\[[\s\S]+\]/);
  if (arr)   { try { const r = JSON.parse(arr[0]);  if (Array.isArray(r)) return r; } catch {} }

  throw new Error(`Cannot parse array of ${expected} prompts from: ${t.slice(0, 200)}`);
}

// ── Helpers ────────────────────────────────────────────────────────────────────

// Format creator spec as plain text for LLM input
export function formatSpec(profile) {
  const items = (profile.setting ?? '').split(/\s*·\s*/).map(s => s.trim()).filter(Boolean);
  return [
    `Label: ${profile.label}`,
    `Age: ${profile.age}`,
    `Role: ${profile.role}`,
    `Tone: ${profile.tone}`,
    `Setting: ${items.join(', ')}`,
  ].join('\n');
}

function calcCost(inputTokens, outputTokens) {
  const r = { input: 1.75 / 1_000_000, output: 8.75 / 1_000_000 };
  return (inputTokens * r.input) + (outputTokens * r.output);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
