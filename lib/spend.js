import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';

const SPEND_FILE = './spend.csv';
// 11-column schema; notes column is optional (empty for video/image rows)
const HEADERS = 'timestamp,brief_id,combo_id,clip_id,model,mode,duration_seconds,task_id,status,estimated_cost_usd,notes';

// Duration-based rates ($/second)
const RATES = {
  std: 0.10,
  pro: 0.20,
  '4k': 0.40,
};

// Token-based rates ($/token) for LLM models
const TOKEN_RATES = {
  'claude-opus-4-6': { input: 1.75 / 1_000_000, output: 8.75 / 1_000_000 },
};

function rate(mode) {
  return RATES[mode?.toLowerCase()] ?? RATES.std;
}

function calcTokenCost(model, inputTokens, outputTokens) {
  const r = TOKEN_RATES[model];
  if (!r) return 0;
  return (inputTokens * r.input) + (outputTokens * r.output);
}

// logSpend({ brief_id, combo_id, clip_id, model, mode, duration, task_id, status })
// For LLM rows: pass input_tokens + output_tokens instead of duration.
// notes is written as col 11; use semicolons inside (avoids CSV comma issues).
export function logSpend({ brief_id, combo_id, clip_id, model, mode, duration, task_id, status, input_tokens, output_tokens, notes }) {
  if (!existsSync(SPEND_FILE)) {
    writeFileSync(SPEND_FILE, HEADERS + '\n', 'utf8');
  }

  let cost;
  let notesField = notes ?? '';

  if (input_tokens != null || output_tokens != null) {
    const inp = input_tokens ?? 0;
    const out = output_tokens ?? 0;
    cost = calcTokenCost(model, inp, out).toFixed(6);
    notesField = notesField || `in=${inp};out=${out}`;
  } else {
    cost = ((duration ?? 0) * rate(mode)).toFixed(4);
  }

  const row = [
    new Date().toISOString(),
    brief_id,
    combo_id,
    clip_id,
    model,
    mode,
    duration ?? 0,
    task_id ?? '',
    status,
    cost,
    notesField,
  ].join(',');
  appendFileSync(SPEND_FILE, row + '\n', 'utf8');
}

export function updateSpendStatus(task_id, newStatus) {
  if (!task_id || !existsSync(SPEND_FILE)) return;
  const lines = readFileSync(SPEND_FILE, 'utf8').split('\n');
  const updated = lines.map(line => {
    if (!line || line.startsWith('timestamp')) return line;
    const cols = line.split(',');
    if (cols[7] === task_id) { cols[8] = newStatus; return cols.join(','); }
    return line;
  });
  writeFileSync(SPEND_FILE, updated.join('\n'), 'utf8');
}

// Update cost and notes columns for a completed LLM job (called once token counts are known).
export function updateSpendRecord(task_id, { status, cost, notes } = {}) {
  if (!task_id || !existsSync(SPEND_FILE)) return;
  const lines = readFileSync(SPEND_FILE, 'utf8').split('\n');
  const updated = lines.map(line => {
    if (!line || line.startsWith('timestamp')) return line;
    const cols = line.split(',');
    if (cols[7] !== task_id) return line;
    if (status != null) cols[8]  = status;
    if (cost   != null) cols[9]  = String(cost);
    if (notes  != null) cols[10] = notes;
    return cols.join(',');
  });
  writeFileSync(SPEND_FILE, updated.join('\n'), 'utf8');
}

export function getSpendSummary({ window = 'all' } = {}) {
  const empty = { total_clips_fired: 0, total_cost_usd: 0, by_brief: {}, by_status: {}, by_model: {}, avg_cost_per_clip: 0 };
  if (!existsSync(SPEND_FILE)) return empty;

  const cutoff = getCutoff(window);
  const rows = readFileSync(SPEND_FILE, 'utf8')
    .split('\n')
    .filter(l => l && !l.startsWith('timestamp'))
    .map(line => {
      // 11-column schema; older rows have 10 columns (no notes)
      const [timestamp, brief_id, , , model, , , task_id, status, estimated_cost_usd] = line.split(',');
      return { timestamp, brief_id, model, task_id, status, cost: Number(estimated_cost_usd) };
    })
    .filter(r => !cutoff || new Date(r.timestamp) >= cutoff);

  if (!rows.length) return empty;

  const by_brief  = {};
  const by_status = {};
  const by_model  = {};
  let total_cost  = 0;

  for (const r of rows) {
    total_cost += r.cost;

    if (!by_brief[r.brief_id]) by_brief[r.brief_id] = { clips: 0, cost: 0 };
    by_brief[r.brief_id].clips++;
    by_brief[r.brief_id].cost = +(by_brief[r.brief_id].cost + r.cost).toFixed(6);

    if (!by_status[r.status]) by_status[r.status] = { clips: 0, cost: 0 };
    by_status[r.status].clips++;
    by_status[r.status].cost = +(by_status[r.status].cost + r.cost).toFixed(6);

    if (!by_model[r.model]) by_model[r.model] = { clips: 0, cost: 0 };
    by_model[r.model].clips++;
    by_model[r.model].cost = +(by_model[r.model].cost + r.cost).toFixed(6);
  }

  return {
    total_clips_fired: rows.length,
    total_cost_usd:    +total_cost.toFixed(6),
    by_brief,
    by_status,
    by_model,
    avg_cost_per_clip: +(total_cost / rows.length).toFixed(6),
  };
}

function getCutoff(window) {
  const d = new Date();
  if (window === 'today')  { d.setHours(0, 0, 0, 0); return d; }
  if (window === 'week')   { d.setDate(d.getDate() - 7); return d; }
  if (window === 'month')  { d.setMonth(d.getMonth() - 1); return d; }
  return null;
}
