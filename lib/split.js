// Splits text into segments of ≤20 words, breaking only at full-stop sentence boundaries.
// Returns an array of { text, words, speaker } objects.
// speaker is 'host'|'guest' when the text contains "Host:"/"Guest:" labels, null otherwise.
// Throws if any single sentence exceeds 20 words — caller must halt and ask for human decision.

const MAX_WORDS = 20;

function countWords(s) {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

// Split text into sentences at full stops followed by whitespace or end of string.
// Handles: . ! ? followed by space/newline/end.
// Does NOT split on abbreviations ending in all-caps (e.g. "GLP-1") — simplified approach.
function toSentences(text) {
  // Normalize whitespace first
  const clean = text.replace(/\s+/g, ' ').trim();
  // Split at ". " or "! " or "? " but not at "..."
  // Also split at end of string after final punctuation
  const raw = clean.split(/(?<=[.!?])\s+/);
  return raw.map(s => s.trim()).filter(Boolean);
}

export function splitText(text, location) {
  const sentences = toSentences(text);

  // Check for oversized individual sentences
  for (const s of sentences) {
    const w = countWords(s);
    if (w > MAX_WORDS) {
      const err = new Error(
        `OVERSIZED SENTENCE (${w} words) at ${location}:\n  "${s}"\n\nThis sentence cannot be split at a full stop. Halt — waiting for human decision.`
      );
      err.oversizedSentence = s;
      err.location = location;
      throw err;
    }
  }

  const segments = [];
  let current = [];
  let currentWords = 0;

  for (const sentence of sentences) {
    const w = countWords(sentence);
    if (currentWords + w > MAX_WORDS && current.length > 0) {
      // Flush current segment
      segments.push({
        text:   current.join(' '),
        words:  currentWords,
        speaker: null,
      });
      current = [sentence];
      currentWords = w;
    } else {
      current.push(sentence);
      currentWords += w;
    }
  }
  if (current.length > 0) {
    segments.push({ text: current.join(' '), words: currentWords, speaker: null });
  }

  return segments;
}

// Split text that may contain "Host:" / "Guest:" speaker labels.
// If labels are present, splits into speaker turns then applies word-count splitting per turn.
// Each segment carries speaker: 'host' | 'guest' | null.
function splitWithSpeaker(text, location) {
  const clean = text.replace(/\s+/g, ' ').trim();

  // Quick check: any speaker labels?
  if (!/\b(?:Host|Guest):/i.test(clean)) {
    return splitText(text, location); // speaker: null already set by splitText
  }

  // Locate all "Host:" / "Guest:" label positions within the clean text
  const labelRe   = /\b(Host|Guest):\s*/gi;
  const positions = [...clean.matchAll(labelRe)];

  // Extract speaker turns
  const turns = [];
  for (let i = 0; i < positions.length; i++) {
    const match   = positions[i];
    const speaker = match[1].toLowerCase();                          // 'host' or 'guest'
    const start   = match.index + match[0].length;                  // after the label
    const end     = i + 1 < positions.length ? positions[i + 1].index : clean.length;
    const turnText = clean.slice(start, end).trim();
    if (turnText) turns.push({ speaker, text: turnText });
  }

  if (turns.length === 0) return splitText(text, location);

  const segments = [];
  for (const turn of turns) {
    const segs = splitText(turn.text, `${location} [${turn.speaker}]`);
    for (const seg of segs) {
      segments.push({ ...seg, speaker: turn.speaker });
    }
  }
  return segments;
}

export function splitBeats(extracted) {
  const { hooks, masterScript, mechanisms, ctas } = extracted;
  const result = {};

  // Hooks — may contain speaker labels in podcast briefs
  for (const [id, text] of Object.entries(hooks)) {
    result[id] = splitWithSpeaker(text, `HOOKS › ${id}`);
  }

  // Master script — setup and payoff may be dialogue in podcast briefs
  result.setup  = splitWithSpeaker(masterScript.setup.text,  `MASTER SCRIPT › setup (${masterScript.setup.timecode})`);
  result.payoff = splitWithSpeaker(masterScript.payoff.text, `MASTER SCRIPT › payoff (${masterScript.payoff.timecode})`);

  // Mechanisms
  for (const [id, text] of Object.entries(mechanisms)) {
    result[id] = splitWithSpeaker(text, `MECHANISM EXPLAINER VARIANTS › B[XX]-${id}`);
  }

  // CTAs
  for (const [id, text] of Object.entries(ctas)) {
    result[id] = splitWithSpeaker(text, `CTA VARIANTS › B[XX]-${id}`);
  }

  return result;
}
