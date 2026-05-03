// Builds the combo assembly recipes from the Wave 1 combos + clip library.

export function buildCombos(extracted, library, comboFilter = null) {
  const { wave1 } = extracted;
  const byId = Object.fromEntries(library.map(c => [c.clip_id, c]));

  const combos = {};
  const entries = comboFilter
    ? Object.entries(wave1).filter(([id]) => id === comboFilter)
    : Object.entries(wave1);

  for (const [comboId, combo] of entries) {
    const { creator, hook, mechanism, cta, label } = combo;
    const sequence = [];

    // Hook
    pushClips(sequence, byId, creator, 'hook', hook, 'hook');

    // Setup (multi-segment)
    pushClips(sequence, byId, creator, 'setup', null, 'setup');

    // Mechanism (multi-segment)
    pushClips(sequence, byId, creator, 'mechanism', mechanism, 'mechanism');

    // Static bridge — editor inserts
    sequence.push({
      type: 'manual_insert',
      beat: 'static_bridge',
      note: 'Editor inserts Nalena product explainer',
    });

    // Payoff (multi-segment)
    pushClips(sequence, byId, creator, 'payoff', null, 'payoff');

    // CTA
    pushClips(sequence, byId, creator, 'cta', cta, 'cta');

    combos[comboId] = { label, creator, sequence };
  }

  return combos;
}

function pushClips(sequence, byId, creator, beat, variant, beatLabel) {
  // Find all clips for this (creator, beat, variant), sorted by segment_index
  const clips = Object.values(byId)
    .filter(c => c.creator === creator && c.beat === beat && c.variant === variant)
    .sort((a, b) => a.segment_index - b.segment_index);

  for (const clip of clips) {
    sequence.push({
      type: 'clip',
      file: `${clip.clip_id}.mp4`,
      beat: beatLabel,
    });
  }
}
