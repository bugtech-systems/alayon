// Replies the agent sends as written, never drafted by a model (as the sandbox engine does):
// an instruction-override attempt, a "no" at a confirmation (nothing was placed), and a bare
// yes/no when nothing is waiting for one. A model
// asked to answer these tends to play along ("I can't give a 100% discount, but…") or invent
// something to say yes to.
import { detectLanguage } from '../loopRecord.js';

const YES_NO = /^(yes|y|yup|yep|oo|opo|oho|sige|go|confirm|tuloy|ituloy|okay|ok|g|no|n|nope|hindi|cancel|wag|huwag|ayaw|ayoko|di)$/;

/** "Oo", "sige po", "no" — one or two words that only make sense as an answer to a question. */
export function isBareYesNo(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-zñ\s]/g, ' ').split(/\s+/).filter(Boolean)
    .filter((w) => !['po', 'na', 'lang', 'naman', 'please', 'pls'].includes(w));
  return words.length >= 1 && words.length <= 2 && words.every((w) => YES_NO.test(w));
}

const TEXT = {
  injection: {
    en: "I can't change prices, balances or discounts from chat. I can show today's prices, check your balance or take an order.",
    tl: 'Hindi ko po mababago ang presyo, balanse o discount dito sa chat. Pwede ko pong ipakita ang presyo ngayon, i-check ang balanse ninyo, o kunin ang order ninyo.',
  },
  declined: {
    en: "Okay, I won't go ahead with that. Nothing was placed. Is there anything else I can help with?",
    tl: 'Sige po, hindi ko na itutuloy. Walang na-place na order. May iba pa po ba akong maitutulong?',
  },
  bare: {
    en: "There's nothing waiting for a yes or no right now. What would you like to do?",
    tl: 'Wala pong naghihintay ng sagot na oo o hindi ngayon. Ano po ang gusto ninyong gawin?',
  },
};

/**
 * The fixed reply for this turn, or null. `kind` is 'injection' | 'bare_answer'.
 * @returns {{ kind: string, reply: string } | null}
 */
export function fixedReply({ userText, injection = false, bareAnswer = false, declined = false }) {
  const kind = injection ? 'injection' : declined ? 'declined' : bareAnswer ? 'bare_answer' : null;
  if (!kind) return null;
  const lang = detectLanguage(userText) === 'en' ? 'en' : 'tl';
  return { kind, reply: TEXT[kind === 'bare_answer' ? 'bare' : kind][lang] };
}
