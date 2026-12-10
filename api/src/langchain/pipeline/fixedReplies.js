// Replies the agent sends as written, never drafted by a model (as the sandbox engine does):
// an instruction-override attempt, a "no" at a confirmation (nothing was placed), a bare
// yes/no when nothing is waiting for one, and a polite close when the customer only says
// thanks or goodbye. A model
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

// Words a closing message is made of ("salamat po, wala na", "ok thanks bye").
const CLOSING_PHRASES = /\b(maraming salamat|salamat|thank you|thank u|thanks|thanx|ty|tnx|(?:wag|huwag|hindi|ayaw ko|ayoko|di) na(?: po)?(?: pala)?|never ?mind|cancel na|wala na(?: po)?(?: iba)?|yun lang|iyon lang|un lang|that'?s all|that is all|nothing else|no more|ok na|okay na|oks na|sige na|noted|bye|goodbye|good bye|paalam|ingat|take care|have a good day|god bless|until next time)\b/g;
const CLOSING_FILLER = /\b(po|na|lang|pala|naman|ulit|din|rin|ok|okay|oks|sige|yes|oo|opo|ah|ay|so|much|very|again|ha|ho|kayo|ninyo|nyo|sa|inyo|for|the|help|tulong|lahat|everything)\b/g;

/** "Salamat po!", "ok na po, thank you", "ay wag na pala", "bye": a message that only closes
 *  the conversation (or walks away from the question the agent asked). */
export function isClosing(text) {
  const s = String(text || '').toLowerCase().replace(/[^a-zñ'\s]/g, ' ');
  if (!s.trim() || s.length > 80 || !CLOSING_PHRASES.test(s)) { CLOSING_PHRASES.lastIndex = 0; return false; }
  CLOSING_PHRASES.lastIndex = 0;
  return !s.replace(CLOSING_PHRASES, ' ').replace(CLOSING_FILLER, ' ').trim();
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
  // Two wordings each, so a second "salamat" does not get the same line back.
  closing: {
    en: ["You're welcome! Thanks for messaging us. Just send a message anytime you need water or help with an order.",
      'Anytime! Have a good day, and message us again whenever you need us.'],
    tl: ['Walang anuman po! Salamat sa pag-message. Mag-message lang po ulit kapag may kailangan kayo.',
      'Salamat din po! Ingat po kayo, at message lang po ulit anytime.'],
  },
  bare: {
    en: "There's nothing waiting for a yes or no right now. What would you like to do?",
    tl: 'Wala pong naghihintay ng sagot na oo o hindi ngayon. Ano po ang gusto ninyong gawin?',
  },
};

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * The fixed reply for this turn, or null. `kind` is 'injection' | 'declined' | 'closing' |
 * 'bare_answer'. A reply identical to one of the last replies is swapped for its other
 * wording, or marked `repeat` so the caller can say something new instead.
 * @returns {{ kind: string, reply: string, repeat?: boolean } | null}
 */
export function fixedReply({ userText, injection = false, bareAnswer = false, declined = false, closing = false, recentReplies = [] }) {
  const kind = injection ? 'injection' : declined ? 'declined' : closing ? 'closing' : bareAnswer ? 'bare_answer' : null;
  if (!kind) return null;
  const lang = detectLanguage(userText) === 'en' ? 'en' : 'tl';
  const options = [TEXT[kind === 'bare_answer' ? 'bare' : kind][lang]].flat();
  const recent = (recentReplies || []).slice(-3);
  const fresh = options.find((o) => !recent.some((r) => same(r, o)));
  return fresh ? { kind, reply: fresh } : { kind, reply: options[0], repeat: true };
}
