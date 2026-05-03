import { readFileSync } from 'node:fs';
import pdfParse from 'pdf-parse';

export async function extractBrief(pdfPath) {
  const buffer = readFileSync(pdfPath);
  const data = await pdfParse(buffer);
  const text = preClean(data.text);

  return {
    hooks:        extractHooks(text),
    masterScript: extractMasterScript(text),
    creators:     extractCreators(text),
    mechanisms:   extractMechanisms(text),
    ctas:         extractCTAs(text),
    wave1:        extractWave1(text),
  };
}

// ── Pre-processing ────────────────────────────────────────────────────────────
// Remove recurring page-header / page-footer artifacts injected by the PDF renderer
// before any section parsing, so they don't pollute extracted text.
// Patterns are intentionally broad so they work for any brief number and client name.
function preClean(raw) {
  return raw
    .replace(/[A-Z][A-Z\s]+ADS\s*[·•]\s*CREATIVE BRIEF LIBRARY[^\n]*/g, '')  // e.g. "NALENA META ADS · CREATIVE BRIEF LIBRARY …"
    .replace(/BRIEF\s+\d+[A-Z0-9]*\s*[·•–—][^\n]*/g, '')                     // e.g. "BRIEF 04 · THE MAINTENANCE TRUTH"
    .replace(/Page\s*\d+[A-Za-z\s]*[·•]\s*Confidential[^\n]*/gi, '')          // e.g. "Page 3of7 Nalena · Confidential"
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Return text between startRe and endRe (endRe optional → takes rest of string).
function slice(text, startRe, endRe) {
  const sm = text.search(startRe);
  if (sm === -1) return null;
  const startMatch = text.slice(sm).match(startRe);
  const contentStart = sm + startMatch[0].length;
  if (!endRe) return text.slice(contentStart).trim();
  const endOffset = text.slice(contentStart).search(endRe);
  return endOffset === -1
    ? text.slice(contentStart).trim()
    : text.slice(contentStart, contentStart + endOffset).trim();
}

// Strip leading/trailing curly or straight quotes and whitespace.
function stripQuotes(s) {
  return s.replace(/^[“”‘’"'\s]+|[“”‘’"'\s]+$/g, '').trim();
}

// Join wrapped lines in a text block into one clean string.
function joinLines(block) {
  return block
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── HOOKS ─────────────────────────────────────────────────────────────────────
function extractHooks(text) {
  const section = slice(text, /\bHOOKS\b/, /\bMASTER SCRIPT\b/);
  if (!section) throw new Error('Could not find HOOKS section in brief');

  const hooks = {};

  // Split on each numbered item (01, 02 ... 05) so we can capture multi-line text.
  // The split regex matches "01  " at the start of a line.
  const parts = section.split(/(?=^\s*0?[1-5][\s.) ]+)/m);

  for (const part of parts) {
    const m = part.match(/^\s*0?([1-5])[\s.) ]+/);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    const rest = part.slice(m[0].length);
    // Join all continuation lines into one string
    hooks[`H${n}`] = joinLines(rest);
  }

  if (Object.keys(hooks).length !== 5) {
    throw new Error(`Expected 5 hooks, extracted ${Object.keys(hooks).length}: ${JSON.stringify(hooks)}`);
  }
  return hooks;
}

// ── MASTER SCRIPT ─────────────────────────────────────────────────────────────
function extractMasterScript(text) {
  const section = slice(text, /\bMASTER SCRIPT\b/, /\bVARIANT LIBRARY\b|\bCREATOR PROFILE/);
  if (!section) throw new Error('Could not find MASTER SCRIPT section in brief');

  // Find all timecodes and their positions in the section
  const timecodeRe = /(\d+:\d+[–—\-]\d+:\d+)/g;
  const indices = [];
  let m;
  while ((m = timecodeRe.exec(section)) !== null) {
    indices.push({ timecode: m[1], pos: m.index + m[0].length });
  }

  if (indices.length < 3) throw new Error(`Expected ≥3 master script beats, found ${indices.length}`);

  const beats = indices.map((item, i) => {
    const end = i + 1 < indices.length ? indices[i + 1].pos - indices[i + 1].timecode.length - 2 : section.length;
    const rawBlock = section.slice(item.pos, end);
    // Strip "Visual:" lines; join the rest
    const spoken = rawBlock
      .split('\n')
      .filter(l => !/^\s*Visual:/i.test(l))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return { timecode: item.timecode, text: stripQuotes(spoken) };
  });

  // Resolve beats by their start second
  function findBeat(startSec) {
    return beats.find(b => {
      const parts = b.timecode.split(/[:\-–—]/);
      const totalSec = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
      return totalSec === startSec;
    });
  }

  const setup   = findBeat(4);   // 0:04
  const bridge  = findBeat(22);  // 0:22
  const payoff  = findBeat(50);  // 0:50
  const endCard = findBeat(58);  // 0:58

  if (!setup)  throw new Error('Could not locate setup beat (0:04–0:18) in MASTER SCRIPT');
  if (!payoff) throw new Error('Could not locate payoff beat (0:50–0:58) in MASTER SCRIPT');

  return {
    setup:   { timecode: setup.timecode,   text: setup.text   },
    bridge:  bridge  ? { timecode: bridge.timecode,   text: bridge.text  } : null,
    payoff:  { timecode: payoff.timecode,  text: payoff.text  },
    endCard: endCard ? { timecode: endCard.timecode,  text: endCard.text } : null,
  };
}

// ── CREATOR PROFILES ──────────────────────────────────────────────────────────
function extractCreators(text) {
  const section = slice(text, /CREATOR PROFILES?\s*[·•]?\s*CAST/, /MECHANISM EXPLAINER/);
  if (!section) throw new Error('Could not find CREATOR PROFILES section in brief');

  const creators = {};
  const blocks = section.split(/(?=B\d+[-–]C[1-4])/);

  for (const block of blocks) {
    const headerMatch = block.match(/^B\d+[-–]C([1-4])/);
    if (!headerMatch) continue;
    const n = headerMatch[1];
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    // lines[0] = "B05-C1", lines[1] = label (or combined "Host + Guest" label)

    const label       = lines[1] || '';
    const settingLine = lines.find(l => /^Setting:/i.test(l)) || '';
    const setting     = settingLine.replace(/^Setting:\s*/i, '').trim();

    // Detect podcast format: label has " + " separator OR block has both Host: and Guest: lines
    const hasHostGuest = lines.some(l => /^Host:/i.test(l)) && lines.some(l => /^Guest:/i.test(l));
    const isPodcast    = label.includes(' + ') || hasHostGuest;

    if (isPodcast) {
      const labelParts = label.split(/\s*\+\s*/);
      creators[`C${n}`] = {
        format: 'podcast',
        host:  extractSubProfile(lines, 'Host',  labelParts[0]?.trim() ?? '', setting),
        guest: extractSubProfile(lines, 'Guest', labelParts[1]?.trim() ?? '', setting),
      };
    } else {
      const ageLine  = lines[2] || '';
      const ageParts = ageLine.split(/\s*[·•]\s*/);
      creators[`C${n}`] = {
        format: 'talking_head',
        label,
        age:     ageParts[0]?.trim() || '',
        role:    ageParts[1]?.trim() || '',
        tone:    ageParts[2]?.trim() || '',
        setting,
      };
    }
  }

  if (Object.keys(creators).length !== 4) {
    throw new Error(`Expected 4 creator profiles, found ${Object.keys(creators).length}`);
  }
  return creators;
}

// Parse a host or guest sub-profile from a creator block's lines.
// roleKey: 'Host' or 'Guest'.  fallbackLabel: derived from the " + " split.
// Setting is inherited from the parent block (shared between host and guest).
function extractSubProfile(lines, roleKey, fallbackLabel, setting) {
  const roleRe  = new RegExp(`^${roleKey}:`, 'i');
  const roleIdx = lines.findIndex(l => roleRe.test(l));

  // Label: text after "Host: " on the role line, or fallback from combined label
  let subLabel = fallbackLabel;
  if (roleIdx !== -1) {
    const rest = lines[roleIdx].replace(new RegExp(`^${roleKey}:\\s*`, 'i'), '').trim();
    if (rest) subLabel = rest;
  }

  // Age·role·tone: first line after the role line that contains · or •,
  // stopping before any Host:/Guest:/Setting:/B\d+ boundary.
  let ageLine = '';
  const scanStart = roleIdx !== -1 ? roleIdx + 1 : 0;
  for (let i = scanStart; i < lines.length; i++) {
    if (/^(?:Host|Guest|Setting|B\d+):/i.test(lines[i])) break;
    if (lines[i].includes('·') || lines[i].includes('•')) { ageLine = lines[i]; break; }
  }
  const ageParts = ageLine.split(/\s*[·•]\s*/);

  return {
    label:   subLabel,
    age:     ageParts[0]?.trim() || '',
    role:    ageParts[1]?.trim() || '',
    tone:    ageParts[2]?.trim() || '',
    setting,
  };
}

// ── MECHANISMS ────────────────────────────────────────────────────────────────
function extractMechanisms(text) {
  const section = slice(text, /MECHANISM EXPLAINER VARIANTS?/, /CTA VARIANTS?/);
  if (!section) throw new Error('Could not find MECHANISM EXPLAINER VARIANTS section in brief');

  const mechanisms = {};
  for (let n = 1; n <= 3; n++) {
    const endPattern = n < 3 ? `B\\d+[-–]M${n + 1}` : '$';
    const re = new RegExp(`B\\d+[-–]M${n}[^\\n]*\\n([\\s\\S]*?)(?=${endPattern})`);
    const m = section.match(re);
    if (!m) throw new Error(`Could not find B[XX]-M${n} in MECHANISM EXPLAINER VARIANTS`);
    const raw = m[1].replace(/^[A-Z][A-Z\s]+\n/, '').trim(); // strip optional subheading
    mechanisms[`M${n}`] = stripQuotes(joinLines(raw));
  }
  return mechanisms;
}

// ── CTAs ──────────────────────────────────────────────────────────────────────
function extractCTAs(text) {
  const section = slice(text, /CTA VARIANTS?/, /PRODUCTION SKELETON|VISUAL DIRECTION|WAVE 1/);
  if (!section) throw new Error('Could not find CTA VARIANTS section in brief');

  const ctas = {};
  for (let n = 1; n <= 3; n++) {
    const endPattern = n < 3 ? `B\\d+[-–]CTA${n + 1}` : '$';
    const re = new RegExp(`B\\d+[-–]CTA${n}[^\\n]*\\n([\\s\\S]*?)(?=${endPattern})`);
    const m = section.match(re);
    if (!m) throw new Error(`Could not find B[XX]-CTA${n} in CTA VARIANTS`);
    const raw = m[1].replace(/^[A-Z][A-Z\s-]+\n/, '').trim();
    ctas[`CTA${n}`] = stripQuotes(joinLines(raw));
  }
  return ctas;
}

// ── WAVE 1 ────────────────────────────────────────────────────────────────────
function extractWave1(text) {
  const section = slice(text, /WAVE\s*1\s*[·•]\s*P0/, /WAVE\s*2/);
  if (!section) throw new Error('Could not find WAVE 1 · P0 section in brief');

  const combos = {};
  // Each combo: standalone "A" on its own line, then recipe "B[XX]-H1 · B[XX]-C1 · B[XX]-M2 · B[XX]-CTA1", then label
  const comboRe = /^([A-E])\s*\n(B\d+[-–]H(\d)\s*[·•]\s*B\d+[-–]C(\d)\s*[·•]\s*B\d+[-–]M(\d)\s*[·•]\s*B\d+[-–]CTA(\d))\s*\n([^\n]+)/gm;
  let m;
  while ((m = comboRe.exec(section)) !== null) {
    combos[m[1]] = {
      label:     m[7].trim(),
      hook:      `H${m[3]}`,
      creator:   `C${m[4]}`,
      mechanism: `M${m[5]}`,
      cta:       `CTA${m[6]}`,
    };
  }

  if (Object.keys(combos).length !== 5) {
    throw new Error(`Expected 5 Wave 1 combos, extracted ${Object.keys(combos).length}: ${JSON.stringify(combos)}`);
  }
  return combos;
}
