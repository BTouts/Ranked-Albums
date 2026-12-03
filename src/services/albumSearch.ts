/**
 * Album search across several catalogs.
 *
 *   Deezer  — primary. Best relevance and typo tolerance in our benchmark
 *             (right album at #1 for 50/52 real-world queries).
 *   iTunes  — secondary, queried in parallel. Its search index misses many
 *             albums (e.g. "phoebe bridgers punisher"), but its ids are what
 *             existing rankings were saved with, so when both catalogs return
 *             the same album we keep the iTunes copy.
 *   MusicBrainz — extended catalog for things no streaming service carries.
 *             Its search API sheds load often, so it only runs (with retries)
 *             when the main search didn't find a good match.
 *
 * Results from all catalogs are scored and de-duplicated in albumMatch.ts.
 * Benchmark + query set: tests/api/search.test.ts (`npm run test:search`).
 */

import type { Album } from "../types/Album"
import { albumKey, cleanTitle, compact, norm, rankCandidates } from "./albumMatch"

export type Source = "itunes" | "deezer" | "musicbrainz"

type Candidate = {
  id: string
  title: string
  artist: string
  year?: string
  coverUrl?: string
  source: Source
  rank: number
  deezerArtistId?: number
}

export type ArtistRef = { id: number; name: string }

export type SearchOutcome = {
  albums: Album[]
  /** Set when the query names an artist — lets the UI offer their full discography. */
  artist?: ArtistRef
  /** True when nothing matched the query well; the UI then tries the extended catalog. */
  needsExtended: boolean
  /** Catalogs that errored. Search still succeeds if at least one answered. */
  failedSources: Source[]
}

/** Search lifecycle as the UI sees it. `outcome` is kept while loading so old results don't flash away. */
export type SearchState =
  | { status: "idle"; outcome: null }
  | { status: "loading"; outcome: SearchOutcome | null }
  | { status: "done"; outcome: SearchOutcome }
  | { status: "error"; outcome: null; error: string }

/** Every primary catalog failed — distinct from "searched fine, found nothing". */
export class SearchUnavailableError extends Error {
  constructor() {
    super("Search is unavailable right now. Check your connection and try again.")
    this.name = "SearchUnavailableError"
  }
}

/** MusicBrainz kept answering 503/429 after retries. */
export class ExtendedBusyError extends Error {
  constructor() {
    super("The extended catalog is busy right now.")
    this.name = "ExtendedBusyError"
  }
}

const MAX_RESULTS = 30
/** A result "matches" when it covers this share of the query's words (typos count ~0.75). */
const GOOD_MATCH = 0.85

const toAlbum = (c: Candidate): Album => ({
  id: c.id,
  title: c.title,
  artist: c.artist,
  year: c.year,
  coverUrl: c.coverUrl,
  rating: 0,
  comparisons: 0,
  placementMatches: 0,
  previousOpponents: [],
})

const abortError = () => new DOMException("Aborted", "AbortError")
export const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError"
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Small LRU cache — retyping/backspacing a query is instant and costs no requests
// ---------------------------------------------------------------------------

class Lru<V> {
  private map = new Map<string, V>()
  constructor(private max: number) {}
  get(k: string): V | undefined {
    const v = this.map.get(k)
    if (v !== undefined) { this.map.delete(k); this.map.set(k, v) }
    return v
  }
  set(k: string, v: V) {
    this.map.delete(k)
    this.map.set(k, v)
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!)
  }
  clear() { this.map.clear() }
}

const searchCache = new Lru<SearchOutcome>(60)
const discographyCache = new Lru<Album[]>(20)

/** For tests. */
export function clearSearchCache() {
  searchCache.clear()
  discographyCache.clear()
}

// ---------------------------------------------------------------------------
// iTunes
// ---------------------------------------------------------------------------

type ItunesResult = {
  wrapperType: string
  collectionType: string
  collectionId: number
  collectionName: string
  artistName: string
  artworkUrl100?: string
  releaseDate?: string
}

/** Drop singles and EPs by name — a track-count filter wrongly hid short albums (Animals, Dopesmoker). */
const isSingleOrEp = (title: string) => / - (Single|EP)$/i.test(title)

async function itunesSearch(term: string, limit: number, signal?: AbortSignal): Promise<Candidate[]> {
  const params = new URLSearchParams({ term, entity: "album", limit: String(limit) })
  const res = await fetch(`https://itunes.apple.com/search?${params}`, { signal })
  if (!res.ok) throw new Error(`iTunes search failed (${res.status})`)
  const data = await res.json()
  return ((data.results ?? []) as ItunesResult[])
    .filter(r => r.wrapperType === "collection" && r.collectionType === "Album" && !isSingleOrEp(r.collectionName))
    .map((r, i): Candidate => ({
      id: String(r.collectionId),
      title: r.collectionName,
      artist: r.artistName,
      year: r.releaseDate?.slice(0, 4),
      coverUrl: r.artworkUrl100?.replace("100x100bb", "600x600bb"),
      source: "itunes",
      rank: i,
    }))
}

// ---------------------------------------------------------------------------
// Deezer
// ---------------------------------------------------------------------------

/**
 * Deezer's API sends no CORS headers, so browsers use its JSONP mode. That
 * means the response runs as a <script> on our page: we trust api.deezer.com
 * the same way we'd trust a CDN script. To remove that trust, point this at a
 * Supabase edge function that proxies Deezer and switch to plain fetch().
 * Node (tests) has no CORS, so it uses fetch() directly.
 */
let jsonpSeq = 0
function jsonp(url: string, signal?: AbortSignal, timeoutMs = 8000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())

    const w = window as unknown as Record<string, unknown>
    const cb = `__deezer_cb_${jsonpSeq++}`
    const script = document.createElement("script")
    let settled = false

    const finish = () => {
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      script.remove()
      // A late response may still call the callback; leave a no-op for a while.
      w[cb] = () => {}
      setTimeout(() => { delete w[cb] }, 30_000)
    }
    const onAbort = () => { if (!settled) { finish(); reject(abortError()) } }

    w[cb] = (data: unknown) => { if (!settled) { finish(); resolve(data) } }
    script.onerror = () => { if (!settled) { finish(); reject(new Error("Deezer request failed")) } }
    const timer = setTimeout(() => { if (!settled) { finish(); reject(new Error("Deezer request timed out")) } }, timeoutMs)
    signal?.addEventListener("abort", onAbort)

    script.src = `${url}${url.includes("?") ? "&" : "?"}output=jsonp&callback=${cb}`
    document.head.appendChild(script)
  })
}

async function deezerGet<T>(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const url = `https://api.deezer.com${path}?${new URLSearchParams(params)}`
  const body = (typeof document === "undefined"
    ? await (await fetch(url, { signal })).json()
    : await jsonp(url, signal)) as { error?: { message?: string; code?: number } }
  // Deezer reports errors (incl. "Quota limit exceeded") inside a 200 response.
  if (body?.error) throw new Error(`Deezer error: ${body.error.message ?? body.error.code}`)
  return body as T
}

type DeezerAlbum = {
  id: number
  title: string
  cover_xl?: string
  record_type?: string
  release_date?: string
  artist?: { id: number; name: string }
}

async function deezerSearch(q: string, signal?: AbortSignal): Promise<Candidate[]> {
  const data = await deezerGet<{ data?: DeezerAlbum[] }>("/search/album", { q, limit: "50" }, signal)
  return (data.data ?? [])
    .filter(d => d.record_type !== "single" && d.record_type !== "ep")
    .map((d, i): Candidate => ({
      id: `dz:${d.id}`,
      title: d.title,
      artist: d.artist?.name ?? "",
      coverUrl: d.cover_xl,
      source: "deezer",
      rank: i,
      deezerArtistId: d.artist?.id,
    }))
}

// ---------------------------------------------------------------------------
// Main search
// ---------------------------------------------------------------------------

/** When two catalogs return the same album, keep iTunes' id/cover (matches older saved rankings). */
const preferItunes = (a: Candidate, b: Candidate) => (a.source === "itunes" ? a : b.source === "itunes" ? b : a)

/** Does the query name this artist? "radiohead ok computer" / "kanye" -> yes; "ok computer" -> no. */
function queryNamesArtist(query: string, artist: string): boolean {
  const ac = compact(artist)
  if (ac.length < 3) return false
  const qc = compact(query)
  if (ac.startsWith(qc) && qc.length >= 4) return true // typing the name: "kany" -> Kanye West
  const qtoks = new Set(norm(query).split(" "))
  const atoks = norm(artist).split(" ").filter(t => t && t !== "the")
  return atoks.length > 0 && atoks.every(t => qtoks.has(t))
}

/** A previous result for this query, if any — lets the UI skip the debounce. */
export function getCachedSearch(query: string): SearchOutcome | undefined {
  return searchCache.get(norm(query))
}

export async function searchAlbums(query: string, signal?: AbortSignal): Promise<SearchOutcome> {
  const cacheKey = norm(query)
  const cached = searchCache.get(cacheKey)
  if (cached) return cached

  const [itunes, deezer] = await Promise.allSettled([
    itunesSearch(query, 200, signal),
    deezerSearch(query, signal),
  ])
  if (signal?.aborted) throw abortError()

  const failedSources: Source[] = []
  if (itunes.status === "rejected") { failedSources.push("itunes"); console.warn("iTunes search failed:", itunes.reason) }
  if (deezer.status === "rejected") { failedSources.push("deezer"); console.warn("Deezer search failed:", deezer.reason) }
  if (failedSources.length === 2) throw new SearchUnavailableError()

  const itunesHits = itunes.status === "fulfilled" ? itunes.value : []
  const deezerHits = deezer.status === "fulfilled" ? deezer.value : []
  const ranked = rankCandidates(query, [...itunesHits, ...deezerHits], preferItunes)

  // Artist intent: the query names the artist of the top result. (Checking only
  // the top result avoids e.g. a band literally called "Ok Computer".)
  let artist: ArtistRef | undefined
  const top = ranked[0]
  if (top && queryNamesArtist(query, top.artist)) {
    const id = deezerHits.find(d => compact(d.artist) === compact(top.artist))?.deezerArtistId
    if (id) artist = { id, name: top.artist }
  }

  const outcome: SearchOutcome = {
    albums: ranked.slice(0, MAX_RESULTS).map(toAlbum),
    artist,
    needsExtended: !ranked.slice(0, 10).some(r => r.coverage >= GOOD_MATCH),
    failedSources,
  }
  // Don't cache partial results — the failed catalog may answer next time.
  if (failedSources.length === 0) searchCache.set(cacheKey, outcome)
  return outcome
}

// ---------------------------------------------------------------------------
// Artist discography
// ---------------------------------------------------------------------------

/** Every studio album by an artist, newest first, one tile per album (editions collapsed). */
export async function fetchArtistAlbums(artist: ArtistRef, signal?: AbortSignal): Promise<Album[]> {
  const cacheKey = String(artist.id)
  const cached = discographyCache.get(cacheKey)
  if (cached) return cached

  const data = await deezerGet<{ data?: DeezerAlbum[] }>(`/artist/${artist.id}/albums`, { limit: "100" }, signal)
  const albums = (data.data ?? []).filter(d => d.record_type === "album")

  // Collapse editions: prefer the plain title ("Abbey Road" over "Abbey Road
  // (Remastered)"), then the earliest release.
  const byKey = new Map<string, DeezerAlbum>()
  for (const d of albums) {
    const k = albumKey({ artist: artist.name, title: d.title })
    const prev = byKey.get(k)
    const plain = (x: DeezerAlbum) => cleanTitle(x.title) === x.title
    if (!prev
      || (plain(d) && !plain(prev))
      || (plain(d) === plain(prev) && (d.release_date ?? "") < (prev.release_date ?? ""))) {
      byKey.set(k, d)
    }
  }

  const result = [...byKey.values()]
    .sort((a, b) => (b.release_date ?? "").localeCompare(a.release_date ?? ""))
    .map(d => toAlbum({
      id: `dz:${d.id}`,
      title: d.title,
      artist: artist.name,
      year: d.release_date?.slice(0, 4),
      coverUrl: d.cover_xl,
      source: "deezer",
      rank: 0,
    }))
  discographyCache.set(cacheKey, result)
  return result
}

// ---------------------------------------------------------------------------
// Extended catalog (MusicBrainz)
// ---------------------------------------------------------------------------

type MbReleaseGroup = {
  id: string
  title: string
  "primary-type"?: string
  "first-release-date"?: string
  "artist-credit"?: { name: string; joinphrase?: string }[]
}

/**
 * MusicBrainz's search endpoint sheds load with 503s (~45% of first attempts in
 * testing), so retry with backoff, honoring Retry-After.
 */
async function musicBrainzFetch(url: string, signal?: AbortSignal, attempts = 4): Promise<Response> {
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(url, { signal })
    if (res.ok) return res
    if (res.status !== 429 && res.status !== 503) throw new Error(`MusicBrainz search failed (${res.status})`)
    if (i === attempts - 1) break
    const retryAfter = Number(res.headers.get("Retry-After"))
    await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 4000) : 700 * 2 ** i)
    if (signal?.aborted) throw abortError()
  }
  throw new ExtendedBusyError()
}

/**
 * Albums from MusicBrainz, for things no streaming service carries. Ids are
 * MusicBrainz release-group UUIDs; covers come from Cover Art Archive in AlbumTile.
 */
export async function searchExtended(query: string, signal?: AbortSignal): Promise<Album[]> {
  const params = new URLSearchParams({ query, fmt: "json", limit: "25" })
  const res = await musicBrainzFetch(`https://musicbrainz.org/ws/2/release-group?${params}`, signal)
  const data = await res.json()
  const candidates = ((data["release-groups"] ?? []) as MbReleaseGroup[])
    .filter(rg => rg["primary-type"] === "Album")
    .map((rg, i): Candidate => ({
      id: rg.id,
      title: rg.title,
      artist: rg["artist-credit"]?.map(a => a.name + (a.joinphrase ?? "")).join("") || "Unknown",
      year: rg["first-release-date"]?.slice(0, 4),
      source: "musicbrainz",
      rank: i,
    }))
  return rankCandidates(query, candidates)
    .filter(c => c.coverage >= 0.5)
    .slice(0, 20)
    .map(toAlbum)
}

// ---------------------------------------------------------------------------
// Genre browsing (onboarding)
// ---------------------------------------------------------------------------

export const GENRES = [
  { label: "Pop", term: "pop" },
  { label: "Hip-Hop", term: "hip hop rap" },
  { label: "Rock", term: "rock" },
  { label: "R&B / Soul", term: "r&b soul" },
  { label: "Alternative", term: "alternative indie" },
  { label: "Electronic", term: "electronic dance" },
  { label: "Country", term: "country" },
  { label: "Jazz", term: "jazz" },
  { label: "Metal", term: "metal" },
  { label: "Classical", term: "classical" },
  { label: "Latin", term: "latin" },
  { label: "Reggae", term: "reggae" },
]

export async function fetchGenreAlbums(genreTerm: string): Promise<Album[]> {
  try {
    const results = await itunesSearch(genreTerm, 50)
    return results.slice(0, 20).map(toAlbum)
  } catch {
    return []
  }
}
