// Builds a deduped clip library from Wave 1 combos.
// Each entry is uniquely keyed by (creator, beat, variant, segment_index).
// comboFilter: optional single combo ID (e.g. "A") — restricts to one combo.

export function buildClipLibrary(extracted, clipsPlanned, comboFilter = null) {
  const { wave1 } = extracted;
  const library = new Map(); // clip_id → entry

  const combos = comboFilter
    ? Object.fromEntries(Object.entries(wave1).filter(([id]) => id === comboFilter))
    : wave1;

  if (comboFilter && Object.keys(combos).length === 0) {
    throw new Error(`Combo "${comboFilter}" not found in Wave 1. Valid: ${Object.keys(wave1).join(', ')}`);
  }

  for (const [comboId, combo] of Object.entries(combos)) {
    const creator = combo.creator; // e.g. "C1"

    // hook
    addClips(library, creator, 'hook', combo.hook, clipsPlanned[combo.hook], [comboId]);

    // setup (creator-specific, no variant suffix)
    addClips(library, creator, 'setup', null, clipsPlanned.setup, [comboId]);

    // mechanism
    addClips(library, creator, 'mechanism', combo.mechanism, clipsPlanned[combo.mechanism], [comboId]);

    // payoff (creator-specific, no variant suffix)
    addClips(library, creator, 'payoff', null, clipsPlanned.payoff, [comboId]);

    // cta
    addClips(library, creator, 'cta', combo.cta, clipsPlanned[combo.cta], [comboId]);
  }

  return Array.from(library.values());
}

function addClips(library, creator, beat, variant, segments, comboIds) {
  const total = segments.length;
  segments.forEach((seg, idx) => {
    const clip_id = makeClipId(creator, beat, variant, idx + 1, total);

    if (library.has(clip_id)) {
      // Deduplicate — just add combo references
      for (const c of comboIds) {
        if (!library.get(clip_id).used_in_combos.includes(c)) {
          library.get(clip_id).used_in_combos.push(c);
        }
      }
      return;
    }

    library.set(clip_id, {
      clip_id,
      creator,
      beat,
      variant:       variant ?? null,
      segment_index: idx + 1,
      total_segments: total,
      text:          seg.text,
      speaker:       seg.speaker ?? null,   // 'host'|'guest' for podcast clips, null for talking_head
      estimated_seconds: clamp(Math.ceil(seg.words / 2.5), 3, 8),
      used_in_combos: [...comboIds],
      status: 'pending',
    });
  });
}

function makeClipId(creator, beat, variant, segIdx, total) {
  if (beat === 'hook')   return `${creator}_hook_${variant}`;
  if (beat === 'cta')    return `${creator}_cta_${variant}`;
  if (total === 1)       return variant ? `${creator}_${beat}_${variant}` : `${creator}_${beat}`;
  return variant
    ? `${creator}_${beat}_${variant}_seg${segIdx}`
    : `${creator}_${beat}_seg${segIdx}`;
}

function clamp(v, min, max) {
  return Math.min(Math.max(v, min), max);
}
