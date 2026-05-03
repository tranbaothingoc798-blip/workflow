// Validates the content of extracted.json after extraction.
// Returns an array of human-readable error strings — empty means valid.
// This runs AFTER extract.js (which throws on missing sections/wrong counts).
// These checks catch empty strings, blank fields, and broken cross-references
// that extraction technically succeeds on but would cause silent failures downstream.

export function validateExtracted(extracted) {
  const errors = [];

  // ── hooks: H1–H5, all non-empty ───────────────────────────────────────────
  for (let n = 1; n <= 5; n++) {
    const key = `H${n}`;
    if (!extracted.hooks?.[key]?.trim()) {
      errors.push(`hooks.${key} — missing or empty`);
    }
  }

  // ── masterScript: setup and payoff required ────────────────────────────────
  if (!extracted.masterScript?.setup?.text?.trim()) {
    errors.push('masterScript.setup.text — missing or empty');
  }
  if (!extracted.masterScript?.payoff?.text?.trim()) {
    errors.push('masterScript.payoff.text — missing or empty');
  }

  // ── creators: C1–C4 ─────────────────────────────────────────────────────────
  // Supports both talking_head (flat fields) and podcast (host/guest sub-profiles).
  for (let n = 1; n <= 4; n++) {
    const key = `C${n}`;
    const c = extracted.creators?.[key];
    if (!c) {
      errors.push(`creators.${key} — missing`);
      continue;
    }
    if (c.format === 'podcast') {
      for (const role of ['host', 'guest']) {
        const sub = c[role];
        if (!sub) { errors.push(`creators.${key}.${role} — missing`); continue; }
        for (const field of ['label', 'age', 'role', 'tone', 'setting']) {
          if (!sub[field]?.trim()) {
            errors.push(`creators.${key}.${role}.${field} — missing or empty`);
          }
        }
      }
    } else {
      // talking_head or legacy (format absent)
      for (const field of ['label', 'age', 'role', 'tone', 'setting']) {
        if (!c[field]?.trim()) {
          errors.push(`creators.${key}.${field} — missing or empty`);
        }
      }
    }
  }

  // ── mechanisms: M1–M3, all non-empty ──────────────────────────────────────
  for (let n = 1; n <= 3; n++) {
    const key = `M${n}`;
    if (!extracted.mechanisms?.[key]?.trim()) {
      errors.push(`mechanisms.${key} — missing or empty`);
    }
  }

  // ── ctas: CTA1–CTA3, all non-empty ────────────────────────────────────────
  for (let n = 1; n <= 3; n++) {
    const key = `CTA${n}`;
    if (!extracted.ctas?.[key]?.trim()) {
      errors.push(`ctas.${key} — missing or empty`);
    }
  }

  // ── wave1: A–E, label non-empty, all references resolve ───────────────────
  const validHooks     = new Set(Object.keys(extracted.hooks     ?? {}));
  const validCreators  = new Set(Object.keys(extracted.creators  ?? {}));
  const validMechs     = new Set(Object.keys(extracted.mechanisms ?? {}));
  const validCtas      = new Set(Object.keys(extracted.ctas      ?? {}));

  for (const letter of ['A', 'B', 'C', 'D', 'E']) {
    const combo = extracted.wave1?.[letter];
    if (!combo) {
      errors.push(`wave1.${letter} — missing`);
      continue;
    }
    if (!combo.label?.trim()) {
      errors.push(`wave1.${letter}.label — missing or empty`);
    }
    if (!validHooks.has(combo.hook)) {
      errors.push(`wave1.${letter}.hook "${combo.hook}" — does not match any extracted hook (${[...validHooks].join(', ') || 'none'})`);
    }
    if (!validCreators.has(combo.creator)) {
      errors.push(`wave1.${letter}.creator "${combo.creator}" — does not match any extracted creator (${[...validCreators].join(', ') || 'none'})`);
    }
    if (!validMechs.has(combo.mechanism)) {
      errors.push(`wave1.${letter}.mechanism "${combo.mechanism}" — does not match any extracted mechanism (${[...validMechs].join(', ') || 'none'})`);
    }
    if (!validCtas.has(combo.cta)) {
      errors.push(`wave1.${letter}.cta "${combo.cta}" — does not match any extracted CTA (${[...validCtas].join(', ') || 'none'})`);
    }
  }

  return errors;
}
