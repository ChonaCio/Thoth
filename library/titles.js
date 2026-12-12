// Which title to show when there are several: English first.
//   - Titles tagged with their language (MangaDex, Kitsu…): an English one ("en", "en-us", "en_jp" is romaji, not English).
//   - Untagged titles (crawled sites, merged works): the one that reads most like English — Latin letters,
//     common English words — over romanized Japanese ("… no …", "Shingeki no Kyojin") and other scripts.
// No dependencies (the crawler processes load it).
const NON_LATIN = /[Ͱ-ϿЀ-ӿ֐-ۿऀ-෿฀-๿ᄀ-ᇿ぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/;
const ENGLISH_WORDS = /\b(the|of|and|a|an|to|in|my|is|are|was|with|for|on|from|your|you|i|me|who|how|what|when|after|before|world|love|life|king|queen|girl|boy|hero|story|tale|days|life|lord|son|daughter|god|dragon|death|night|time|return|reborn|level|tower|academy|villain|duke|princess|prince)\b/i;
const ROMAJI = /\b(no|wa|ga|wo|ni|de|mo|desu|shi|kun|san|chan|sama|sensei|senpai|tachi|naru|suru|kara|made|ore|boku|watashi|kimi|sekai|tensei|isekai|monogatari|seikatsu|yuusha|maou|kyojin|shingeki)\b|[āēīōū]|ou\b|uu/i;

// How much a title reads like English (higher is better)
function englishScore(t) {
  t = String(t || '').trim();
  if (!t) return -10;
  if (NON_LATIN.test(t)) return -5;
  let s = 0;
  if (/^[\x20-\x7e‘’“”–—…]+$/.test(t)) s += 2;
  if (ENGLISH_WORDS.test(t)) s += 2;
  if (ROMAJI.test(t)) s -= 3;
  return s;
}
const isEnglishTag = lang => /^en([-_](?!jp)[a-z]+)?$/i.test(String(lang || ''));

// From titles tagged by language — [{ lang, title }] or MangaDex-style [{ en: '…' }, { 'ja-ro': '…' }] — the English
// one, else null
function taggedEnglish(list) {
  for (const x of list || []) {
    if (!x) continue;
    if (x.lang && x.title) { if (isEnglishTag(x.lang)) return x.title; continue; }
    for (const [lang, title] of Object.entries(x)) if (isEnglishTag(lang) && title) return title;
  }
  return null;
}
// Words of other Latin-script languages that English titles don't use ("El Rey Demonio", "Le Roi des Démons")
const FOREIGN_WORDS = /\b(el|los|las|del|una?|une|les|du|des|aux|der|das|und|ein|eine|mit|dos|das|uma|com|nas|nos|il|della|dei)\b/i;
// A title that already reads as English: Latin letters only, no romanized Japanese, no other language's words
const looksEnglish = t => englishScore(t) >= 2 && !ROMAJI.test(String(t)) && !FOREIGN_WORDS.test(String(t));
// The best of several untagged titles: English-looking first, then the order given (the first is the default).
// A first title that is already English stays, even when another one scores higher ("Jujutsu Kaisen" isn't
// replaced by "Sorcery Fight")
function preferEnglish(titles) {
  const list = (titles || []).filter(t => t && String(t).trim());
  if (!list.length) return '';
  if (looksEnglish(list[0])) return list[0];
  let best = list[0], bestScore = englishScore(best);
  for (const t of list.slice(1)) { const s = englishScore(t); if (s > bestScore + 1) { best = t; bestScore = s; } } // (clearly better only)
  return best;
}

/* ---------------- what isn't part of a title: noise and version markers ----------------
 * "Solo Leveling (Official) - engsub"            → Solo Leveling
 * "Tower of God - Fake Scans"  (the source's name) → Tower of God
 * "One Piece [AI ANIMATION]"                       → One Piece, version animated
 * "Berserk (Raw) Uncensored", "Berserk - Full Colored" → Berserk, versions raw + uncensored / colored
 * "Berserk (Fan Colored)", "Berserk Fan Colored"   → Berserk, version colored
 * Versions: colored, raw, uncensored, animated (as the library's: "Work (Colored)"). */
const EDITION_ORDER = ['colored', 'raw', 'uncensored', 'animated'];
const MARKERS = [
  [/^(?:ai[\s_-]*animation|ai[\s_-]*cc|ai[\s_-]*anime|motion(?:[\s_-]*comics?)?|animated|animation|anime[\s_-]*version)$/i, 'animated'],
  [/^(?:(?:full|in|digital|fan(?:[\s_-]*made)?)?[\s_-]*(?:colou?r(?:ed)?|colou?ri[sz]ed)(?:[\s_-]*(?:version|edition|ver\.?))?)$/i, 'colored'],
  // (other languages: "a color", "coloreado", "colorido", "en couleur", "koloriert", "farbig")
  [/^(?:(?:a|en|em|full|in)[\s_-]+)?(?:colou?read[oa]|colorid[oa]|coloriz(?:ado|ada)|couleurs?|koloriert|farbig|farbversion)(?:[\s_-]*(?:version|edition|edici[oó]n|vers[aã]o|ver\.?))?$|^(?:a|em)[\s_-]+(?:color|cores)$/i, 'colored'],
  [/^(?:フル)?カラー(?:版)?$|^(?:풀)?컬러(?:판)?$|^(?:全彩|彩色)(?:版)?$/, 'colored'],
  [/^(?:raws?|raw[\s_-]*(?:scans?|version|edition))$/i, 'raw'],
  [/^(?:uncensored|uncen(?:sored)?)(?:[\s_-]*(?:version|edition|ver\.?))?$/i, 'uncensored'],
  [/^(?:regular|normal|original(?:[\s_-]*version)?|base)$/i, 'base']
];
// Bare words at the end that are versions ("Solo Leveling Raw"): only these, never "base" words (a title may end in "Original")
// (an "Official" before it goes too: "Solo Leveling Official Colored")
const BARE_END = /(?:^|[\s\-–—|:,])((?:official[\s_-]+)?(?:(?:full[\s_-]*|fan[\s_-]*)?colou?r(?:ed)?|raws?|uncensored|uncen|ai[\s_-]*animation|ai[\s_-]*cc|motion(?:[\s_-]*comics?)?))\s*$/i;
// Not part of a title: "(Official)", "[Eng Sub]", " - engsub"…
const NOISE = /^(?:official(?:[\s_-]*(?:translation|release|english))?|oficial|officiel(?:le)?|offiziell|eng(?:lish)?[\s_-]*sub(?:bed|s)?|engsub|eng|english|en|scans?|scanlations?|webtoons?|manhwa|manga|manhua|webcomics?|comics?|(?:light|web)[\s_-]*novels?|novels?|hd|new|completed?|ongoing|free)$/i;
// The kind of work a title names ("(Official Manhwa)"): the catalog's types
const KIND_WORDS = [[/^manhwa$/i, 'manhwa'], [/^manhua$/i, 'manhua'], [/^manga$/i, 'manga'], [/^(?:webtoons?|webcomics?)$/i, 'webcomic'], [/^comics?$/i, 'comic'], [/^(?:(?:light|web)[\s_-]*)?novels?$/i, 'novel']];
const kindOf = s => { const x = String(s).trim(); for (const [re, k] of KIND_WORDS) if (re.test(x)) return k; return null; };
// Words that only say "this version" ("Colored Version", "Official Release"): fine next to a version or noise word
const FILLER = /^(?:version|edition|ver\.?|release|translation|translated)$/i;
const markerOf = s => { const x = String(s).trim(); for (const [re, e] of MARKERS) if (re.test(x)) return e; return null; };
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// → { title, editions: ['raw', 'uncensored'], edition: the main one (animated > colored > uncensored > raw) or null }
// opts.sourceNames: names to drop as a tail (" - Fake Scans"); opts.bare: also bare version words at the end
// opts.noise: false keeps noise words (only versions are taken out; the library's folder names)
// opts.remove: text an administrator listed as never part of a title (removed wherever it is, any case)
function parseTitle(raw, { sourceNames = [], bare = true, noise = true, remove = [] } = {}) {
  const isNoise = p => noise && NOISE.test(String(p).trim());
  const kinds = new Set();
  // What a bracketed part or tail is: [versions and 'noise'], or null when it's part of the title. One word or
  // phrase ("Raw", "Official"), or several in a row, each a version, noise or a filler word: "Official Colored",
  // "Official Manhwa", "Colored Webtoon Version", "Official English Raw", "Full Color Official Translation"
  const partKinds = p => {
    const x = String(p).trim();
    const one = markerOf(x) || (isNoise(x) ? 'noise' : null);
    if (one) { if (one === 'noise' && kindOf(x)) kinds.add(kindOf(x)); return [one]; }
    if (!noise) return null;
    const w = x.split(/[\s_]+/).filter(Boolean);
    if (w.length < 2 || w.length > 8) return null;
    const walk = i => {
      if (i === w.length) return [];
      for (let j = Math.min(w.length, i + 3); j > i; j--) {
        const piece = w.slice(i, j).join(' ');
        const k = markerOf(piece) || (isNoise(piece) ? 'noise' : FILLER.test(piece) ? 'filler' : null);
        if (!k) continue;
        const rest = walk(j);
        if (rest) return [{ k, piece }].concat(rest);
      }
      return null;
    };
    const runs = walk(0);
    if (!runs || runs.every(r => r.k === 'filler')) return null;
    runs.forEach(r => { if (r.k === 'noise' && kindOf(r.piece)) kinds.add(kindOf(r.piece)); });
    return runs.map(r => (r.k === 'filler' ? 'noise' : r.k));
  };
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  for (const r of remove) { const x = String(r || '').trim(); if (x) t = t.replace(new RegExp(escapeRe(x), 'gi'), ' '); }
  if (remove.length) t = t.replace(/[\[(]\s*[\])]/g, ' ').replace(/\s+/g, ' ').trim(); // (brackets left empty)
  const editions = new Set();
  // "Read Solo Leveling Manga Online - Site" → Solo Leveling
  const read = noise && /^read\s+(.+?)\s+(?:manga|manhwa|manhua|webtoon|comics?|novel)?\s*(?:online|for free)\b/i.exec(t);
  if (read) t = read[1];
  // A source's name as a tail or in brackets
  for (const name of sourceNames.filter(n => n && String(n).trim().length > 1)) {
    const n = escapeRe(String(name).trim());
    t = t.replace(new RegExp(`\\s*[\\[(]\\s*${n}\\s*[\\])]`, 'gi'), ' ').replace(new RegExp(`\\s*[-–—|:]\\s*${n}\\s*$`, 'i'), '').trim();
  }
  // Bracketed parts: versions and noise go, anything else stays ("(2019)", "(Novel)" is noise)
  for (let i = 0; i < 6; i++) {
    const before = t;
    // (full-width and East Asian brackets too: "【Colored】", "（Raw）", "「Uncensored」")
    t = t.replace(/\s*[\[(【（「〔『]\s*([^\])】）」〕』[(【（「〔『]{1,40}?)\s*[\])】）」〕』]/g, (whole, inner) => {
      const parts = inner.split(/\s*[,/+&]\s*|\s+-\s+/).map(partKinds);
      if (parts.every(Boolean)) { [].concat(...parts).forEach(k => { if (k !== 'noise' && k !== 'base') editions.add(k); }); return ' '; }
      return whole;
    }).replace(/\s+/g, ' ').trim();
    // Tails after a separator: " - engsub", " | Official", " - Raw", " - Official Colored"
    const tail = /\s*[-–—|:]\s*([^-–—|:]{1,40})$/.exec(t);
    if (tail && tail.index > 0) {
      const ks = partKinds(tail[1]);
      if (ks) { ks.forEach(k => { if (k !== 'noise' && k !== 'base') editions.add(k); }); t = t.slice(0, tail.index).trim(); }
    }
    if (bare) {
      const m = BARE_END.exec(t);
      // (only with enough title left: "Eat Raw" stays a title)
      if (m && m.index > 0 && t.slice(0, m.index).replace(/[\s\-–—|:,]+$/, '').length >= 5) {
        const k = markerOf(m[1].replace(/^official[\s_-]+/i, ''));
        if (k) { editions.add(k); t = t.slice(0, m.index).trim(); }
      }
    }
    t = t.replace(/[\s\-–—|:,]+$/, '').trim();
    if (t === before) break;
  }
  const list = EDITION_ORDER.filter(e => editions.has(e));
  const main = ['animated', 'colored', 'uncensored', 'raw'].find(e => editions.has(e)) || null;
  // kind: the kind of work the title named ("(Official Manhwa)" → manhwa), when it named one only
  return { title: t || String(raw || '').trim(), editions: list, edition: main, kind: kinds.size === 1 ? [...kinds][0] : null };
}

/* ---------------- several titles in one line ("Other names: A; B, C") ----------------
 * Strong separators always split: a line break, ";", "|", "•", "·", a slash with spaces around it (" / ", never
 * "Fate/stay night") and their full-width forms. Commas ("," "、" "，") split only when there's no strong one, and
 * never:
 *   - inside brackets or quotes                       "Kaguya-sama (Love, War)"
 *   - inside a title already known (the work's own)   "Love, Chunibyo & Other Delusions"
 *   - before a word in lowercase                      "Wait, what?"
 *   - after an interjection or a form of address      "Yes, My Lord", "Sorry, Hero"
 *   - around a piece that is only a number            "1, 2, 3 Go"
 * sep: the separator a site template gives (a comma one keeps the comma rules). known: titles never cut. */
const OPEN = '([{「『【〈《“', CLOSE = ')]}」』】〉》”';
const WEAK_SEP = ',、，';
const INTERJECTION = /^(?:yes|no|oh|ah|aah|hey|hi|hello|goodbye|bye|sorry|please|thanks|thank you|well|wait|okay|ok|so|but|now|dear|oops|wow|yo|alas|look|listen|hmm|um|uh|ugh|sir|madam|miss|mister|darling|honey|baby|master|my lord|my lady|then|still|again|however|yet|and|or|oi|ara|eh)[!?.…~]*$/i;
function splitTitles(text, opts = {}) {
  let s = String(text || '');
  if (!s.trim()) return [];
  // (known titles with a separator in them: kept whole)
  const keep = [];
  const known = [...new Set((opts.known || []).map(k => String(k || '').trim()).filter(k => k.length > 2 && /[,、，;；|｜•·\/／\n]/.test(k)))].sort((a, b) => b.length - a.length);
  for (const k of known) {
    s = s.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => { keep.push(m); return '\u0000' + (keep.length - 1) + '\u0000'; });
  }
  const sep = opts.sep ? String(opts.sep) : null;
  const sepWeak = sep && sep.trim().length === 1 && WEAK_SEP.includes(sep.trim());
  // Where it could split: { at, len, strong }, outside brackets and quotes
  const cuts = [];
  let depth = 0, quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (OPEN.includes(c)) { depth++; continue; }
    if (CLOSE.includes(c)) { if (depth) depth--; continue; }
    if (c === '"') { quoted = !quoted; continue; }
    if (depth || quoted) continue;
    if (sep) {
      if (s.startsWith(sep, i)) { cuts.push({ at: i, len: sep.length, strong: !sepWeak, c: sep }); i += sep.length - 1; }
      else if (c === '\n') cuts.push({ at: i, len: 1, strong: true, c });
      continue;
    }
    if (c === '\n' || ';；|｜•·'.includes(c)) cuts.push({ at: i, len: 1, strong: true, c });
    else if ((c === '/' || c === '／') && /\s/.test(s[i - 1] || '') && /\s/.test(s[i + 1] || '')) cuts.push({ at: i, len: 1, strong: true, c });
    else if (WEAK_SEP.includes(c)) cuts.push({ at: i, len: 1, strong: false, c });
  }
  const strong = cuts.some(x => x.strong);
  const use = sep ? cuts : cuts.filter(x => x.strong === strong);
  // Pieces, each with the separator before it
  const pieces = [];
  let from = 0, before = null;
  for (const x of use) { pieces.push({ t: s.slice(from, x.at), before }); before = x.c; from = x.at + x.len; }
  pieces.push({ t: s.slice(from), before });
  const out = [];
  for (const p of pieces) {
    const t = p.t.trim();
    if (!t) continue;
    const prev = out.length ? out[out.length - 1] : null;
    const weakJoin = prev != null && p.before && WEAK_SEP.includes(p.before) &&
      (/^[a-z]/.test(t) || INTERJECTION.test(prev.trim()) || /^[\d\s.]+$/.test(prev) || /^[\d\s.]+[!?]*$/.test(t));
    if (weakJoin) out[out.length - 1] = prev + (p.before === ',' ? ', ' : p.before) + t;
    else out.push(t);
  }
  const back = t => t.replace(/\u0000(\d+)\u0000/g, (m, n) => keep[Number(n)]);
  return [...new Set(out.map(t => back(t).replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

// A work's "title" that is a label the site shows next to it, not its name: its status ("On going", "Completed"), a
// badge ("New", "Hot"), a kind ("Manhwa"), a button ("Read now"), or nothing. A crawl that reads one takes another
// title instead (goodTitle).
const NOT_A_TITLE = /^[\s([【「#*•·|:-]*(?:on[\s_-]*going|ongoing|on[\s_-]*hold|completed?|complete|finished|ended|end|hiatus|dropped|cancell?ed|discontinued|releasing|publishing|upcoming|coming soon|status|new|hot|updated?|up|free|premium|locked|vip|top|trending|popular|manga|manhwa|manhua|webtoon|comics?|novel|read(?:\s+(?:now|more|online|first|last))?|start reading|continue reading|bookmark|untitled|no title|n\/a|unknown|null|undefined|title)[\s)\]】」!.:*-]*$/i;
const isNotTitle = t => { const s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); return !s || NOT_A_TITLE.test(s) || /^[\d\s.,:/-]+$/.test(s); };
// A title from a work's address: ".../manga/solo-leveling-ragnarok/" → "Solo Leveling Ragnarok" (ids and numbers at
// the end dropped: "…/series/solo-leveling-0f3a9c21", "…/title/12345-solo-leveling")
function titleFromUrl(url) {
  let seg = '';
  try { seg = decodeURIComponent(new URL(String(url)).pathname).split('/').filter(Boolean).pop() || ''; } catch { return ''; }
  seg = seg.replace(/\.(?:html?|php|aspx?)$/i, '').replace(/^\d+[-_]+/, '').replace(/[-_]+(?:[0-9a-f]{6,}|\d{3,})$/i, '');
  const words = seg.split(/[-_+\s]+/).filter(Boolean);
  if (!words.length || words.every(w => /^\d+$/.test(w))) return '';
  return words.map(w => w[0].toLocaleUpperCase() + w.slice(1)).join(' ');
}
// The first of these that is a title (not a status, badge or empty), or ''
function goodTitle(candidates) {
  for (const c of candidates) if (!isNotTitle(c)) return String(c).replace(/\s+/g, ' ').trim();
  return '';
}

// A genre or tag that names a version: "Colored", "Full Color", "Full Colored", "Coloured", "Uncensored", "Raw" →
// 'colored' | 'uncensored' | 'raw'; else null. (Not the animated words: a site's "Animation" genre is about anime.)
function tagEdition(tag) {
  const e = markerOf(String(tag || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim());
  return e === 'colored' || e === 'uncensored' || e === 'raw' ? e : null;
}

// A catalog work's versions, found automatically: what its title says ("Work (Colored)", "Work - Full Colored"; given
// as titleEditions), its page's address ("/manga/work-colored/") and its genres, tags or categories ("Colored",
// "Full Color", "Uncensored" among the others). A color tag on a manhwa, manhua, webtoon or comic says nothing:
// those are in color anyway. → ['colored', …] (EDITION_ORDER)
function workEditions(titleEditions, { url = '', terms = [], type = '' } = {}) {
  const eds = new Set(titleEditions || []);
  const slug = titleFromUrl(url || '');
  if (slug) for (const e of parseTitle(slug).editions) eds.add(e);
  const inColor = /manhwa|manhua|webtoon|webcomic|comic|novel/i.test(String(type || ''));
  for (const t of terms || []) { const e = tagEdition(t); if (e && !(e === 'colored' && inColor)) eds.add(e); }
  return EDITION_ORDER.filter(e => eds.has(e));
}

module.exports = { isNotTitle, titleFromUrl, goodTitle, englishScore, isEnglishTag, taggedEnglish, preferEnglish, looksEnglish, splitTitles, parseTitle, tagEdition, workEditions, EDITION_ORDER };
