// Text utilities shared by the browser and Node: normalisation for English,
// Tagalog, Cebuano and Waray (Taglish), plus a small TF-IDF + trigram scorer.

const STOP = new Set(`po ang ng na ba yung yong ko ako nyo niyo mo ka the a an i my me to of is are please pls
lang naman sana pala din rin nga hin bi man kay sa si ni at ay ito iyan yan dito diyan you your we our us it
and or for with on in be do does can could would hello hi good morning salamat thanks thank`.split(/\s+/));

// Canonical forms. Keys are regexes over normalised text, applied before tokenising.
const CANON = [
  [/\b(gallons?|galons?|galon|gal|container[s]?|bottles?|round(?:s)?)\b/g, (m) => (m.startsWith('round') ? 'round galon' : 'galon')],
  [/\b(utang|balance|balanse|unpaid|owe|outstanding|bayarin)\b/g, 'balance'],
  [/\b(magkano|presyo|price|prices|tag pera|tagpira|how much|cost)\b/g, 'price'],
  [/\b(mag ?order|pa ?order|order(?:s)?|orderin|bili|bibili|purchase)\b/g, 'order'],
  [/\b(pa ?deliver|padeliver|deliver(?:y|ies)?|padara|dara|hatid|ihatid)\b/g, 'deliver'],
  [/\b(pa ?cancel|paki ?cancel|i ?cancel|cancel(?:led)?|huwag na|hindi na|ayaw na)\b/g, 'cancel'],
  [/\b(subscribe|subscription|mag ?subscribe|suskribi)\b/g, 'subscribe'],
  [/\b(unsubscribe|opt ?out|stop messages|stop)\b/g, 'unsubscribe'],
  [/\b(kailan|kelan|san ?o|when)\b/g, 'when'],
  [/\b(nasaan|hain|where|asa)\b/g, 'where'],
  [/\b(ilan|pira|how many|pila)\b/g, 'howmany'],
  [/\b(status|update|na ?deliver)\b/g, 'status'],
  [/\b(refill|pa ?refill|refil)\b/g, 'refill'],
  [/\b(bukas|buwas|tomorrow|ugma)\b/g, 'tomorrow'],
  [/\b(gcash|maya|paymaya|bayad|magbayad|payment|pay|cash)\b/g, (m) => (m === 'gcash' || m === 'maya' || m === 'paymaya' ? `${m} payment` : 'payment')],
  [/\b(hulam|hiniram|gin ?hulam|naibabalik|ibalik|borrowed|return)\b/g, 'borrowed'],
  [/\b(account|profile|akon|account ko)\b/g, 'account'],
  [/\b(tulong|help|unsaun|paano|how)\b/g, 'help'],
];

export function normalize(text) {
  let t = String(text || '').toLowerCase();
  t = t.replace(/[’']/g, '').replace(/[-_/]/g, ' ').replace(/[^\p{L}\p{N}\s.]/gu, ' ');
  t = t.replace(/\.(?!\d)/g, ' ');
  for (const [re, rep] of CANON) t = t.replace(re, rep);
  return t.replace(/\s+/g, ' ').trim();
}

export function tokens(text) {
  return normalize(text).split(' ').filter((w) => w && !STOP.has(w));
}

function trigrams(text) {
  const s = ` ${normalize(text)} `;
  const g = new Set();
  for (let i = 0; i < s.length - 2; i++) g.add(s.slice(i, i + 3));
  return g;
}

export function trigramSim(a, b) {
  const A = trigrams(a), B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// A retrieval index over arbitrary docs. textOf(doc) gives the indexed text.
export class TextIndex {
  constructor(docs, textOf) {
    this.docs = docs;
    this.textOf = textOf;
    this.df = new Map();
    this.vecs = docs.map((d) => {
      const tf = new Map();
      for (const w of tokens(textOf(d))) tf.set(w, (tf.get(w) || 0) + 1);
      for (const w of tf.keys()) this.df.set(w, (this.df.get(w) || 0) + 1);
      return tf;
    });
    this.n = docs.length || 1;
    this.vecs = this.vecs.map((tf) => this.#weigh(tf));
  }

  #idf(w) {
    return Math.log(1 + this.n / (1 + (this.df.get(w) || 0))) + 0.5;
  }

  #weigh(tf) {
    const v = new Map();
    let norm = 0;
    for (const [w, c] of tf) {
      const x = (1 + Math.log(c)) * this.#idf(w);
      v.set(w, x);
      norm += x * x;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [w, x] of v) v.set(w, x / norm);
    return v;
  }

  // Returns [{doc, score, lexical, fuzzy}] sorted by score desc.
  search(query, k = 5) {
    const qtf = new Map();
    for (const w of tokens(query)) qtf.set(w, (qtf.get(w) || 0) + 1);
    const q = this.#weigh(qtf);
    const out = this.docs.map((doc, i) => {
      let lexical = 0;
      for (const [w, x] of q) lexical += x * (this.vecs[i].get(w) || 0);
      const fuzzy = trigramSim(query, this.textOf(doc));
      return { doc, lexical, fuzzy, score: 0.65 * lexical + 0.35 * fuzzy };
    });
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }
}

// --- Entity extraction -----------------------------------------------------

const NUMBER_WORDS = {
  one: 1, isa: 1, usa: 1, two: 2, dalawa: 2, duha: 2, three: 3, tatlo: 3, tulo: 3, four: 4, apat: 4, upat: 4,
  five: 5, lima: 5, six: 6, anim: 6, unom: 6, seven: 7, pito: 7, eight: 8, walo: 8, nine: 9, siyam: 9, ten: 10, sampu: 10, napulo: 10,
};

export function extractEntities(text) {
  const raw = String(text || '');
  const low = raw.toLowerCase();
  const e = {};
  const phone = raw.replace(/[\s-]/g, '').match(/(\+?63|0)9\d{9}/);
  if (phone) e.contact_number = phone[0].replace(/^\+?63/, '0');
  const ref = raw.match(/\bRF-\d{8}-\d{4}\b/i);
  if (ref) e.order_id = ref[0].toUpperCase();
  const qty = low.match(/\b(\d{1,2})\s*(?:ka\s+)?(?:galon|gallons?|galons?|round|slim|alkaline|refill|pcs|x)\b/) ||
    low.match(/\b(?:ng|hin|of|order)\s+(\d{1,2})\b/);
  if (qty) e.quantity = Number(qty[1]);
  else {
    for (const [w, n] of Object.entries(NUMBER_WORDS)) {
      if (new RegExp(`\\b${w}\\b\\s*(?:ka\\s+)?(galon|gallons?|round|slim|refill)`).test(low)) { e.quantity = n; break; }
    }
  }
  if (/\bslim\b/.test(low)) e.size = 'slim';
  else if (/\balkaline\b/.test(low)) e.size = 'alkaline';
  else if (/\bround\b|5 ?gal/.test(low)) e.size = 'round';
  if (/\b(bukas|buwas|tomorrow|ugma)\b/.test(low)) e.schedule = /umaga|morning|aga/.test(low) ? 'tomorrow morning' : 'tomorrow';
  else if (/\b(ngayon|today|karon|yana|now)\b/.test(low)) e.schedule = 'today';
  const addr = raw.match(/\b(?:sa|at|address[: ]+)\s+((?:brgy\.?|barangay|purok|blk|block|street|st\.?)[^,.!?]{3,60})/i);
  if (addr) e.address = addr[1].trim();
  if (/same address|parehong address|same place/.test(low)) e.address = 'same as last order';
  const name = raw.match(/\b(?:ako si|I am|I'm|my name is|name ko)\s+([A-Z][a-z]+)(?:\s+([A-Z][a-z]+))?/);
  if (name) { e.first_name = name[1]; if (name[2]) e.last_name = name[2]; e.name = [name[1], name[2]].filter(Boolean).join(' '); }
  return e;
}

const YES = /^(oo|opo|yes|yep|yeah|sige|go|tuloy|ok|okay|confirm|g|game|sure|hu o|huo|oo na|tama|correct|proceed|continue)\b/i;
const NO = /^(no|hindi|di|wag|huwag|ayaw|cancel|stop|dili|diri|nope|ay hindi|hindi na)\b/i;

export function yesNo(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!,]/g, ' ').replace(/\s+/g, ' ');
  if (NO.test(t) || /\b(hindi na|ayaw na|huwag na|wag na|nevermind|never mind)\b/.test(t)) return 'no';
  if (YES.test(t) || /\b(tuloy|confirm|go na|ituloy)\b/.test(t)) return 'yes';
  return null;
}

export function detectDialect(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  const score = (words) => words.reduce((s, w) => s + (t.includes(` ${w} `) ? 1 : 0), 0);
  const waray = score(['hin', 'buwas', 'hain', 'pira', 'padara', 'akon', 'gin', 'san-o', 'yana', 'ka']);
  const ceb = score(['unsaun', 'unsa', 'asa', 'ugma', 'karon', 'pila', 'nako', 'bitaw']);
  const tag = score(['po', 'ng', 'ang', 'ko', 'kailan', 'nasaan', 'ilan', 'bukas', 'yung', 'opo', 'sana', 'na', 'ba']);
  const eng = score(['the', 'my', 'is', 'what', 'when', 'where', 'how', 'i', 'please', 'order', 'can']);
  const ranked = [['waray', waray * 1.4], ['cebuano', ceb * 1.4], ['tagalog', tag], ['english', eng]].sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] === 0) return 'english';
  if (ranked[0][0] === 'tagalog' && eng >= 2) return 'taglish';
  return ranked[0][0];
}

// Splits a message into clauses that may each carry an intent.
export function segment(text) {
  return String(text || '')
    .split(/\s*(?:;|\?\s+|\.\s+(?=[A-Z])|\band then\b|\bthen\b|\btapos\b|\bat saka\b|\bpati na\b|\balso\b|\band also\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 2);
}

// Small deterministic PRNG for reproducible exploration and simulations.
export function rng(seed = 1) {
  let s = typeof seed === 'number' ? seed : [...String(seed)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const uid = (p = 'id') => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
