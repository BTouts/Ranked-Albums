/**
 * Live search-quality benchmark: runs real queries against iTunes + Deezer and
 * checks the expected album shows up near the top.
 *
 *   npm run test:search
 *
 * Catalogs change over time, so the suite asserts on overall hit rates rather
 * than requiring every query to pass; the printed report shows what moved.
 * Queries are spaced out to stay well under iTunes' rate limit.
 */
import { describe, it, expect, beforeAll } from "vitest"
import { searchAlbums, clearSearchCache, type SearchOutcome } from "../../src/services/albumSearch"
import { compact } from "../../src/services/albumMatch"

// [query, expected artist (substring), expected title (substring), category]
const QUERIES: [string, string, string, string][] = [
  ["good kid maad city", "kendrick lamar", "good kid", "title-punct"],
  ["to pimp a butterfly", "kendrick lamar", "to pimp a butterfly", "title"],
  ["to pimp a butt", "kendrick lamar", "to pimp a butterfly", "partial"],
  ["radiohead ok computer", "radiohead", "ok computer", "artist+title"],
  ["ok computer", "radiohead", "ok computer", "title"],
  ["radiohed kid a", "radiohead", "kid a", "typo"],
  ["kendrik lamar damn", "kendrick lamar", "damn", "typo"],
  ["radiohead amnesiac", "radiohead", "amnesiac", "artist+title"],
  ["beatles revolver", "beatles", "revolver", "artist+title"],
  ["revolver", "beatles", "revolver", "ambiguous"],
  ["blonde frank ocean", "frank ocean", "blond", "artist+title"],
  ["ctrl", "sza", "ctrl", "ambiguous"],
  ["1989 taylor swift", "taylor swift", "1989", "artist+title"],
  ["yes close to the edge", "yes", "close to the edge", "short-album"],
  ["sleep dopesmoker", "sleep", "dopesmoker", "short-album"],
  ["pink floyd animals", "pink floyd", "animals", "short-album"],
  ["deathconsciousness", "have a nice life", "deathconsciousness", "indie"],
  ["duster stratosphere", "duster", "stratosphere", "indie"],
  ["ants from up there", "black country", "ants from up there", "indie"],
  ["census designated", "jane remover", "census designated", "indie"],
  ["the first glass beach album", "glass beach", "first glass beach album", "indie"],
  ["bjork homogenic", "bjork", "homogenic", "diacritics"],
  ["agaetis byrjun", "sigur ros", "agaetis byrjun", "diacritics"],
  ["el mal querer", "rosalia", "el mal querer", "diacritics"],
  ["un verano sin ti", "bad bunny", "un verano sin ti", "title"],
  ["weezer blue album", "weezer", "weezer", "self-titled"],
  ["led zeppelin iv", "led zeppelin", "iv", "self-titled"],
  ["madvillainy", "madvillain", "madvillainy", "title"],
  ["in the aeroplane over the sea", "neutral milk hotel", "aeroplane", "title"],
  ["my beautiful dark twisted fantasy", "kanye", "my beautiful dark twisted fantasy", "title"],
  ["loveless", "my bloody valentine", "loveless", "ambiguous"],
  ["the money store", "death grips", "the money store", "title"],
  ["igor", "tyler", "igor", "ambiguous"],
  ["tyler the creator flower boy", "tyler", "flower boy", "artist+title"],
  ["mac miller swimming", "mac miller", "swimming", "artist+title"],
  ["kanye west", "kanye", "", "artist-only"],
  ["phoebe bridgers punisher", "phoebe bridgers", "punisher", "artist+title"],
  ["the national boxer", "the national", "boxer", "artist+title"],
  ["twin fantasy", "car seat headrest", "twin fantasy", "indie"],
  ["mitski be the cowboy", "mitski", "be the cowboy", "artist+title"],
  ["slowdive souvlaki", "slowdive", "souvlaki", "artist+title"],
  ["boygenius the record", "boygenius", "the record", "artist+title"],
  ["ye kanye", "kanye", "ye", "ambiguous"],
  ["bon iver for emma", "bon iver", "for emma", "artist+title"],
  ["black sabbath paranoid", "black sabbath", "paranoid", "artist+title"],
  ["abbey road", "beatles", "abbey road", "title"],
  ["carrie and lowell", "sufjan", "carrie and lowell", "title-punct"],
  ["sufjan stevens illinois", "sufjan", "illinois", "artist+title"],
  ["radiohead", "radiohead", "", "artist-only"],
  ["mf doom mm food", "doom", "mm food", "title-punct"],
]

// Albums not on Deezer or iTunes — search should flag them for the extended catalog.
const NOT_ON_STREAMING = ["exmilitary", "lift your skinny fists"]

// Queries that name an artist — search should offer the discography.
const ARTIST_QUERIES: [string, string][] = [
  ["radiohead", "radiohead"],
  ["kanye west", "kanye west"],
  ["mac miller swimming", "mac miller"],
]

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const GAP_MS = 1200

function hitRank(outcome: SearchOutcome, artist: string, title: string): number {
  const i = outcome.albums.findIndex(a => compact(a.artist).includes(compact(artist)) && compact(a.title).includes(compact(title)))
  return i === -1 ? Infinity : i + 1
}

describe("album search quality (live)", () => {
  const ranks = new Map<string, number>()
  const outcomes = new Map<string, SearchOutcome>()

  beforeAll(async () => {
    clearSearchCache()
    const all = [...QUERIES.map(q => q[0]), ...NOT_ON_STREAMING]
    for (const q of all) {
      outcomes.set(q, await searchAlbums(q))
      await sleep(GAP_MS)
    }
    for (const [q, artist, title] of QUERIES) ranks.set(q, hitRank(outcomes.get(q)!, artist, title))

    const rows = QUERIES.map(([q, , , cat]) => {
      const r = ranks.get(q)!
      const o = outcomes.get(q)!
      return `${(r === Infinity ? "MISS" : "#" + r).padEnd(5)} ${q.padEnd(36)} ${cat.padEnd(13)} top: ${o.albums[0] ? `${o.albums[0].artist} – ${o.albums[0].title}` : "(none)"}${o.failedSources.length ? `  [failed: ${o.failedSources}]` : ""}`
    })
    console.log("\nSearch benchmark\n" + rows.join("\n"))
  }, 180_000)

  it("no catalog errors", () => {
    const failed = [...outcomes.entries()].filter(([, o]) => o.failedSources.length).map(([q, o]) => `${q}: ${o.failedSources}`)
    expect(failed).toEqual([])
  })

  it("puts the expected album first for at least 85% of queries", () => {
    const top1 = [...ranks.values()].filter(r => r <= 1).length
    expect(top1 / QUERIES.length).toBeGreaterThanOrEqual(0.85)
  })

  it("shows the expected album in the first row (top 4) for at least 94% of queries", () => {
    const misses = QUERIES.filter(([q]) => ranks.get(q)! > 4).map(([q]) => q)
    expect(misses.length / QUERIES.length, `outside top 4: ${misses.join(", ")}`).toBeLessThanOrEqual(0.06)
  })

  it("doesn't show the same album twice in the first 12 tiles", () => {
    for (const [q, o] of outcomes) {
      const keys = o.albums.slice(0, 12).map(a => compact(a.artist) + "|" + compact(a.title))
      expect(new Set(keys).size, q).toBe(keys.length)
    }
  })

  it("asks for the extended catalog when streaming catalogs don't have the album", () => {
    for (const q of NOT_ON_STREAMING) expect(outcomes.get(q)!.needsExtended, q).toBe(true)
  })

  it("doesn't hit the extended catalog when the main search found it", () => {
    const needless = QUERIES.filter(([q]) => ranks.get(q)! <= 4 && outcomes.get(q)!.needsExtended).map(([q]) => q)
    expect(needless.length, `needlessly extended: ${needless.join(", ")}`).toBeLessThanOrEqual(2)
  })

  it("recognizes artist searches", () => {
    for (const [q, artist] of ARTIST_QUERIES) {
      expect(compact(outcomes.get(q)?.artist?.name ?? ""), q).toBe(compact(artist))
    }
    expect(outcomes.get("ok computer")!.artist, "title-only query").toBeUndefined()
  })
})
