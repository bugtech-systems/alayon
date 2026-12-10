// The agent profile (Studio v2 §9): seven plain choices that replace raw numbers as the way a
// store sets how its agent talks and understands. Stored in ai_settings.metadata.profile; on
// save it also writes the settings it drives (temperature, reply length, thresholds, style),
// so the pipeline reads the same columns as before.

export const PROFILE_CHOICES = Object.freeze({
  tone: ['warm', 'neutral', 'formal'],
  language: ['match', 'taglish', 'filipino', 'english'],
  length: ['short', 'medium', 'detailed'],
  creativity: ['precise', 'balanced', 'expressive'],
  understanding: ['strict', 'balanced', 'exploratory'],
  when_unsure: ['handoff', 'ask', 'fallback'],
});

export const PROFILE_DEFAULTS = Object.freeze({
  name: '', role: '', tone: 'warm', language: 'match', length: 'medium',
  creativity: 'balanced', understanding: 'balanced', when_unsure: 'handoff', notes: '',
});

const LENGTH = { short: 240, medium: 480, detailed: 900 };
const TEMPERATURE = { precise: 0, balanced: 0.3, expressive: 0.7 };
const UNDERSTANDING = {
  strict: { confidence_threshold: 0.55, ambiguity_gap: 0.08, rag_min_score: 0.4 },
  balanced: { confidence_threshold: 0.35, ambiguity_gap: 0.04, rag_min_score: 0.3 },
  exploratory: { confidence_threshold: 0.25, ambiguity_gap: 0.02, rag_min_score: 0.22 },
};
const TONE_TEXT = {
  warm: 'Warm and friendly. Use "po" with Tagalog speakers.',
  neutral: 'Neutral and to the point.',
  formal: 'Polite and formal: full sentences, "po" and "opo" with Tagalog speakers, no slang.',
};
const LANGUAGE_TEXT = {
  match: 'Reply in the customer\'s language (English, Filipino or Taglish).',
  taglish: 'Reply in Taglish (natural Filipino-English).',
  filipino: 'Reply in Filipino.',
  english: 'Reply in English.',
};
const LENGTH_TEXT = {
  short: 'One or two sentences.',
  medium: 'Up to four sentences.',
  detailed: 'Explain fully when it helps, in short paragraphs or bullets.',
};

const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const pick = (key, v) => (PROFILE_CHOICES[key].includes(v) ? v : PROFILE_DEFAULTS[key]);

/** A profile with every field valid; unknown values fall back to the defaults. */
export function normalizeProfile(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    name: clip(src.name, 60),
    role: clip(src.role, 120),
    tone: pick('tone', src.tone),
    language: pick('language', src.language),
    length: pick('length', src.length),
    creativity: pick('creativity', src.creativity),
    understanding: pick('understanding', src.understanding),
    when_unsure: pick('when_unsure', src.when_unsure),
    notes: String(src.notes ?? '').trim().slice(0, 1000),
  };
}

/** The style instruction compose adds as # RESPONSE STYLE. */
export function profileStyle(profile) {
  const p = normalizeProfile(profile);
  return [TONE_TEXT[p.tone], LANGUAGE_TEXT[p.language], LENGTH_TEXT[p.length], p.notes].filter(Boolean).join(' ');
}

/** The settings a profile drives, as ai_settings columns. */
export function profileSettings(profile) {
  const p = normalizeProfile(profile);
  return {
    temperature: TEMPERATURE[p.creativity],
    max_response_length: LENGTH[p.length],
    ...UNDERSTANDING[p.understanding],
    response_style: profileStyle(p),
  };
}

const nearest = (table, value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Object.entries(table).reduce((best, [k, v]) => (Math.abs(v - n) < Math.abs(table[best] - n) ? k : best), fallback);
};

/**
 * The store's profile: the saved one, or one read off its current numbers for a store that
 * never saved one. A custom style text is kept as the profile's extra instructions.
 */
export function profileFromSettings(row = {}) {
  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  if (meta.profile && typeof meta.profile === 'object') return { profile: normalizeProfile(meta.profile), inferred: false };
  const conf = Number(row?.confidence_threshold);
  const understanding = Number.isFinite(conf)
    ? nearest(Object.fromEntries(Object.entries(UNDERSTANDING).map(([k, v]) => [k, v.confidence_threshold])), conf, 'balanced')
    : 'balanced';
  const style = String(row?.response_style || '').trim();
  return {
    profile: normalizeProfile({
      creativity: row?.temperature == null ? 'balanced' : nearest(TEMPERATURE, row.temperature, 'balanced'),
      length: row?.max_response_length == null ? 'medium' : nearest(LENGTH, row.max_response_length, 'medium'),
      understanding,
      // 'taglish' is the old default style key, not an instruction.
      notes: style && style.toLowerCase() !== 'taglish' ? style : '',
    }),
    inferred: true,
  };
}

/** The first line of the reply prompt: who the agent is. Null keeps the built-in line. */
export function personaLine(profile) {
  const p = normalizeProfile(profile);
  if (!p.name && !p.role) return null;
  const who = p.name ? `"${p.name.replace(/"/g, '')}"` : 'the assistant';
  return `You are ${who}, ${p.role || 'the store\'s assistant'}.`;
}
