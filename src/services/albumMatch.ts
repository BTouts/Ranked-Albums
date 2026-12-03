/**
 * Text normalization, album identity, and relevance ranking for search.
 *
 * Pure functions with no I/O, so they're shared by search (ranking + merging
 * results from several catalogs) and by the rankings layer (recognizing that an
 * album from Deezer is the same album already saved from iTunes).
 */

/** Lowercase, strip accents and punctuation: "Björk" -> "bjork", "m.A.A.d" -> "maad". */
export function norm(s = ""): string {
  return s
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/ð/g, "d").replace(/þ/g, "th")
    .replace(/&/g, " and ")
    .replace(/[.'’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

export const compact = (s = "") => norm(s).replace(/ /g, "")

const EDITION_RE = /\s*[([][^)\]]*(deluxe|remaster|edition|version|expanded|anniversary|explicit|clean|bonus|super|mono|stereo|reissue)[^)\]]*[)\]]/gi

/** Title without edition labels: "Abbey Road (Remastered)" -> "Abbey Road". */
export function cleanTitle(title: string): string {
  return title.replace(EDITION_RE, "").replace(/ - (Single|EP)$/i, "").trim()
}

/** Identity of an album across catalogs: same artist + same title (ignoring editions). */
export function albumKey(a: { artist: string; title: string }): string {
  return compact(a.artist) + "|" + compact(cleanTitle(a.title))
}

// ---------------------------------------------------------------------------
// Relevance scoring
// ---------------------------------------------------------------------------

/** Karaoke/tribute acts — junk whatever the title. */
const JUNK_RE = /karaoke|tribute|in the style of|made famous|lullaby|8[- ]bit|string quartet|vitamin|instrumental versions?|cover versions?|reimagined by/i
/**
 * Words in a title that mark someone else's take on the searched artist
 * ("Radiohead Piano Renditions", "Christopher O'Riley Plays Radiohead"). Only
 * penalized when the album's artist isn't the one searched for, so a real
 * "Solo Piano" album by the searched artist is unaffected.
 */
const COVER_TITLE_RE = /\b(plays|performs|renditions?|reimagined|homage|tribute|covers?|songs of|music of|piano|cello|lo-?fi|lullab\w*|8[- ]bit|instrumental|orchestral|symphonic|acoustic versions?)\b/i
const LIVE_RE = /\blive\b/i
const STOP = new Set(["the", "a", "an", "of", "and", "by", "album", "lp", "ep"])

function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

/** 1 = exact token, 0.9 = prefix of last token (still typing), 0.8 = joined, 0.75 = typo. */
function tokenMatch(qt: string, ctoks: string[], ccompact: string, isLast: boolean): number {
  let best = 0
  for (const ct of ctoks) {
    if (ct === qt) return 1
    if (isLast && qt.length >= 2 && ct.startsWith(qt)) best = Math.max(best, 0.9)
    if (qt.length >= 4 && lev(qt, ct) <= (qt.length >= 8 ? 2 : 1)) best = Math.max(best, 0.75)
  }
  if (best < 0.8 && qt.length >= 2 && ccompact.includes(qt)) best = 0.8 // "mm food" vs "MM..FOOD"
  return best
}

function fieldCoverage(fieldToks: string[], qset: Set<string>): number {
  const toks = fieldToks.filter(t => !STOP.has(t))
  if (!toks.length) return 0
  return toks.filter(t => qset.has(t)).length / toks.length
}

export type RankInput = {
  title: string
  artist: string
  /** Position in the source's own (popularity-ordered) results. */
  rank: number
  /** Which catalog returned it; copies from 2+ catalogs get a small boost. */
  source?: string
  corroborated?: boolean
}

export type Scored = { score: number; coverage: number }

/**
 * How well a candidate matches the query.
 * `coverage` (0–1) is the share of query words found in artist + title; it's
 * what decides whether a search "found it" or needs the extended catalog.
 */
export function scoreCandidate(query: string, c: RankInput): Scored {
  const qtoks = norm(query).split(" ").filter(Boolean)
  const qset = new Set(qtoks)
  const title = cleanTitle(c.title)
  const ttoks = norm(title).split(" ").filter(Boolean)
  const atoks = norm(c.artist).split(" ").filter(Boolean)
  const all = [...atoks, ...ttoks]
  const allCompact = all.join("")

  let num = 0, den = 0
  qtoks.forEach((qt, i) => {
    const w = STOP.has(qt) ? 0.3 : 1
    den += w
    num += w * tokenMatch(qt, all, allCompact, i === qtoks.length - 1)
  })
  const coverage = den ? num / den : 0

  const qc = compact(query), tc = compact(title), ac = compact(c.artist)
  const exact = qc === tc || qc === ac + tc || qc === tc + ac ? 1 : 0
  const exactArtist = qc === ac ? 1 : 0 // "radiohead" -> Radiohead's albums, not a tribute titled "Radiohead"
  const prior = 1 / (1 + 0.12 * c.rank)
  const artistCov = fieldCoverage(atoks, qset)
  const junk =
    (JUNK_RE.test(c.artist + " " + c.title) && !JUNK_RE.test(query))
    || (COVER_TITLE_RE.test(c.title) && !COVER_TITLE_RE.test(query) && artistCov === 0 && !exactArtist)
      ? 1 : 0
  const edition = c.title !== title ? 0.15 : 0
  const live = LIVE_RE.test(c.title) && !LIVE_RE.test(query) ? 0.6 : 0

  const score =
    3 * coverage
    + 0.8 * fieldCoverage(ttoks, qset)
    + 0.5 * artistCov
    + 1.0 * exact
    + 1.2 * exactArtist
    + 1.2 * prior
    + (c.corroborated ? 0.3 : 0)
    - 3 * junk - edition - live

  return { score, coverage }
}

/**
 * Score, collapse duplicates (editions and cross-catalog copies), and sort.
 * `pickIdentity` chooses which copy of a duplicate supplies the album's
 * id/cover — e.g. prefer iTunes so ids match albums saved before Deezer existed.
 */
export function rankCandidates<T extends RankInput & { title: string; artist: string }>(
  query: string,
  candidates: T[],
  pickIdentity: (a: T, b: T) => T = a => a,
): (T & Scored & { corroborated: boolean })[] {
  const groups = new Map<string, { best: T & Scored; identity: T; sources: Set<string | undefined> }>()
  for (const c of candidates) {
    const s = { ...c, ...scoreCandidate(query, c) }
    const k = albumKey(c)
    const g = groups.get(k)
    if (!g) { groups.set(k, { best: s, identity: c, sources: new Set([c.source]) }); continue }
    if (s.score > g.best.score) g.best = s
    g.identity = pickIdentity(g.identity, c)
    g.sources.add(c.source)
  }

  return [...groups.values()]
    .map(({ best, identity, sources }) => {
      // Keep the best copy's rank/title for scoring, but the chosen copy's identity.
      const merged = { ...identity, rank: best.rank, corroborated: sources.size > 1 }
      return { ...merged, ...scoreCandidate(query, merged) }
    })
    .sort((a, b) => b.score - a.score)
}
