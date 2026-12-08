// Online lookups: name/CAS -> formula, CAS, synonyms, GHS pictograms.
// PubChem first; when it does not know the name, the name is cleaned up, spell-checked, and
// tried in NCI CACTUS and Wikidata, which can give a CAS or CID for PubChem or their own data.
// The parse* functions are pure so they can be tested on recorded responses.
import { isValidCas, normalizeCas } from './cas.js';

const API = 'https://pubchem.ncbi.nlm.nih.gov/rest';

export function parseProperties(json) {
  const p = json?.PropertyTable?.Properties?.[0];
  return p ? { cid: p.CID, formula: p.MolecularFormula || '', title: p.Title || '', iupac: p.IUPACName || '' } : null;
}

export function parseSynonyms(json, max = 15) {
  const all = json?.InformationList?.Information?.[0]?.Synonym || [];
  const cas = all.find(s => /^\d{2,7}-\d{2}-\d$/.test(s) && isValidCas(s)) || '';
  // keep short, human-looking names; drop registry codes like "UNII-ND2M416302"
  const names = all.filter(s => s !== cas && s.length <= 40 && !/^[A-Z0-9]+[-_][A-Z0-9-]{5,}$/.test(s)
    && !/^\d{2,7}-\d{2}-\d$/.test(s));
  return { cas, synonyms: names.slice(0, max) };
}

// GHS: PubChem lists several sources; the first record is the curated summary.
export function parseGhs(json) {
  const out = { pictograms: [], hazards: [], signal: '' };
  const infos = [];
  (function walk(o) {
    if (Array.isArray(o)) return o.forEach(walk);
    if (o && typeof o === 'object') {
      if (o.Name && o.Value) infos.push(o);
      Object.values(o).forEach(walk);
    }
  })(json?.Record?.Section);
  const firstRef = infos.find(i => i.Name === 'Pictogram(s)')?.ReferenceNumber;
  for (const i of infos) {
    if (firstRef !== undefined && i.ReferenceNumber !== firstRef) continue;
    const swm = i.Value.StringWithMarkup || [];
    if (i.Name === 'Pictogram(s)') {
      for (const s of swm) for (const m of s.Markup || []) if (m.Type === 'Icon' && m.Extra) out.pictograms.push(m.Extra);
    } else if (i.Name === 'Signal') {
      out.signal ||= swm[0]?.String || '';
    } else if (i.Name === 'GHS Hazard Statements') {
      for (const s of swm) { const h = /^(H\d{3}[A-Za-z]*)/.exec(s.String); if (h) out.hazards.push(h[1]); }
    }
  }
  out.pictograms = [...new Set(out.pictograms)];
  out.hazards = [...new Set(out.hazards)];
  return out;
}

export const safetyUrl = cid => `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}#section=Safety-and-Hazards`;

const getJson = async (url, fetchFn) => {
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
};
const getText = async (url, fetchFn) => {
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return (await r.text()).trim();
};

// Grade and packaging words that labels add to the name but databases do not know.
const GRADE = /\b(?:ACS|AR|CP|HPLC|GC|LC-?MS|reagent ?plus|puriss|absolute|abs|anhydrous|extra dry|dry|for analysis|for synthesis|analytical|grade|reagent|technical|pure|sterile|emsure|ultrapure)\b\.?|\bp\.a\.|[≥>]?\s?\d+(?:\.\d+)?\s?%/gi;
export function cleanName(name) {
  return String(name || '').replace(/\([^)]*\)|\[[^\]]*\]|[®™]/g, ' ').replace(GRADE, ' ')
    .replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const PROPS = 'property/MolecularFormula,IUPACName,Title/JSON';

const squash = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// Name searches sometimes land on an unrelated compound (PubChem maps "Dulbecco's phosphate buffered
// saline" to perfluoropropane). Keep a hit only if a word of the query shows up in its names.
export function resembles(query, r) {
  const names = squash([r.title, ...(r.synonyms || [])].join(' '));
  const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
  return !words.length || words.some(w => names.includes(w)) || names.includes(squash(query));
}

// PubChem by name, CAS or CID. Returns null when PubChem does not know it.
async function fromPubchem(q, fetchFn, ns = 'name') {
  let props;
  try {
    props = parseProperties(await getJson(`${API}/pug/compound/${ns}/${encodeURIComponent(q)}/${PROPS}`, fetchFn));
  } catch { return null; }
  if (!props) return null;
  const [syn, ghs] = await Promise.all([
    getJson(`${API}/pug/compound/cid/${props.cid}/synonyms/JSON`, fetchFn).then(parseSynonyms).catch(() => ({ cas: '', synonyms: [] })),
    getJson(`${API}/pug_view/data/compound/${props.cid}/JSON?heading=GHS+Classification`, fetchFn).then(parseGhs)
      .catch(() => ({ pictograms: [], hazards: [], signal: '' })),
  ]);
  return {
    source: 'PubChem', cid: props.cid, title: props.title, formula: props.formula,
    cas: syn.cas, synonyms: syn.synonyms,
    ghs: [...ghs.pictograms, ...ghs.hazards], signal: ghs.signal,
    sds_url: safetyUrl(props.cid),
  };
}

// PubChem's own spelling suggestions ("acetophenon" -> "ACETOPHENONE").
async function suggest(q, fetchFn) {
  try {
    const j = await getJson(`${API}/autocomplete/compound/${encodeURIComponent(q)}/json?limit=1`, fetchFn);
    return j?.dictionary_terms?.compound?.[0] || '';
  } catch { return ''; }
}

// NCI CACTUS resolver: knows many names PubChem does not. Plain-text answers, one per line.
const CACTUS = 'https://cactus.nci.nih.gov/chemical/structure';
async function fromCactus(q, fetchFn) {
  const get = what => getText(`${CACTUS}/${encodeURIComponent(q)}/${what}`, fetchFn).catch(() => '');
  const casList = (await get('cas')).split('\n').map(s => s.trim()).filter(isValidCas);
  if (!casList.length) return null;
  const [formula, iupac] = await Promise.all([get('formula'), get('iupac_name')]);
  return { source: 'NCI CACTUS', title: q, formula: formula.split('\n')[0], cas: casList[0],
    synonyms: iupac ? [iupac.split('\n')[0]] : [], ghs: [], signal: '', sds_url: '' };
}

// Wikidata: CAS (P231), formula (P274), PubChem CID (P662).
const WD = 'https://www.wikidata.org/w/api.php';
const claim = (e, p) => e?.claims?.[p]?.[0]?.mainsnak?.datavalue?.value;
async function fromWikidata(q, fetchFn) {
  try {
    const s = await getJson(`${WD}?action=wbsearchentities&search=${encodeURIComponent(q)}&language=en&type=item&limit=5&format=json&origin=*`, fetchFn);
    const ids = (s.search || []).map(x => x.id);
    if (!ids.length) return null;
    const d = await getJson(`${WD}?action=wbgetentities&ids=${ids.join('|')}&props=claims|labels|aliases&languages=en&format=json&origin=*`, fetchFn);
    // the first search hit that is a chemical (has a CAS, formula or CID)
    const e = ids.map(id => d.entities?.[id]).find(e => claim(e, 'P231') || claim(e, 'P274') || claim(e, 'P662'));
    if (!e) return null;
    // Wikidata writes formulas with subscript digits
    const formula = String(claim(e, 'P274') || '').replace(/[₀-₉]/g, c => String(c.charCodeAt(0) - 0x2080));
    const cas = claim(e, 'P231') || '';
    return { source: 'Wikidata', title: e.labels?.en?.value || q, formula,
      cas: isValidCas(cas) ? cas : '', cid: Number(claim(e, 'P662')) || undefined,
      synonyms: (e.aliases?.en || []).map(a => a.value).filter(a => a.length <= 40).slice(0, 10),
      ghs: [], signal: '', sds_url: '' };
  } catch { return null; }
}

// A CAS or CID found elsewhere is looked up in PubChem for its hazards; the other source's data is the fallback.
async function viaPubchem(r, fetchFn) {
  const p = (r.cid && await fromPubchem(r.cid, fetchFn, 'cid')) || (r.cas && await fromPubchem(r.cas, fetchFn));
  return p ? { ...p, source: `${r.source} → PubChem` } : r;
}

// Look up by CAS (preferred, unambiguous) or name. Returns null when no source knows it.
export async function lookup({ name, cas }, fetchFn = fetch) {
  if (cas && isValidCas(cas)) {
    const r = await fromPubchem(normalizeCas(cas), fetchFn);
    if (r) return r;
  }
  const raw = String(name || '').trim();
  if (!raw) return null;
  const clean = cleanName(raw) || raw;
  const names = [...new Set([raw, clean])];
  for (const n of names) {
    const r = await fromPubchem(n, fetchFn);
    if (r && resembles(n, r)) return r;
  }
  // a spelling suggestion only counts when it is a small edit of what was typed
  const s = await suggest(clean, fetchFn);
  if (s && squash(s) !== squash(clean) && editDistance(squash(s), squash(clean)) <= Math.max(1, Math.floor(squash(clean).length / 5))) {
    const r = await fromPubchem(s, fetchFn);
    if (r) return { ...r, source: `PubChem (${s})` };
  }
  for (const n of names) {
    const r = await fromCactus(n, fetchFn) || await fromWikidata(n, fetchFn);
    if (r && resembles(n, r)) return viaPubchem(r, fetchFn);
  }
  return null;
}
