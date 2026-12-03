import { describe, it, expect, vi, beforeEach } from "vitest"
import {
  searchAlbums, searchExtended, fetchArtistAlbums, getCachedSearch, clearSearchCache,
  SearchUnavailableError, ExtendedBusyError,
} from "./albumSearch"

const itunes = (id: number, collectionName: string, artistName: string) => ({
  wrapperType: "collection", collectionType: "Album", collectionId: id, collectionName, artistName,
  artworkUrl100: "https://is1.mzstatic.com/x/100x100bb.jpg", releaseDate: "2020-01-01T00:00:00Z",
})
const deezer = (id: number, title: string, artist: string, record_type = "album") => ({
  id, title, record_type, cover_xl: `https://cdn-images.dzcdn.net/${id}.jpg`, artist: { id: 99, name: artist },
})

type Route = (url: string) => { status?: number; body?: unknown; headers?: Record<string, string> }

function mockFetch(route: Route) {
  const fn = vi.fn(async (url: string) => {
    const r = route(String(url))
    if (r.status === -1) throw new TypeError("Failed to fetch")
    return {
      ok: (r.status ?? 200) < 400,
      status: r.status ?? 200,
      headers: new Headers(r.headers ?? {}),
      json: async () => r.body,
    }
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

beforeEach(() => {
  vi.unstubAllGlobals()
  clearSearchCache()
})

describe("searchAlbums", () => {
  it("merges iTunes and Deezer, keeping one tile per album with the iTunes id", async () => {
    mockFetch(url => url.includes("itunes")
      ? { body: { results: [itunes(1, "Punisher", "Phoebe Bridgers")] } }
      : { body: { data: [deezer(5, "Punisher", "Phoebe Bridgers"), deezer(6, "Stranger in the Alps", "Phoebe Bridgers")] } })

    const out = await searchAlbums("phoebe bridgers punisher")
    expect(out.albums.map(a => a.id)).toEqual(["1", "dz:6"])
    expect(out.needsExtended).toBe(false)
    expect(out.failedSources).toEqual([])
    expect(out.artist).toEqual({ id: 99, name: "Phoebe Bridgers" })
  })

  it("filters singles and EPs but keeps short albums", async () => {
    mockFetch(url => url.includes("itunes")
      ? { body: { results: [
          { ...itunes(1, "Animals", "Pink Floyd"), trackCount: 5 },
          itunes(2, "Pigs - Single", "Pink Floyd"),
          itunes(3, "Some EP - EP", "Pink Floyd"),
        ] } }
      : { body: { data: [deezer(7, "Pigs", "Pink Floyd", "single")] } })

    const out = await searchAlbums("pink floyd animals")
    expect(out.albums.map(a => a.title)).toEqual(["Animals"])
  })

  it("still returns results when one catalog fails, and reports it", async () => {
    mockFetch(url => url.includes("itunes")
      ? { status: 503 }
      : { body: { data: [deezer(5, "Swimming", "Mac Miller")] } })

    const out = await searchAlbums("mac miller swimming")
    expect(out.albums).toHaveLength(1)
    expect(out.failedSources).toEqual(["itunes"])
  })

  it("treats Deezer errors inside a 200 response as failures", async () => {
    mockFetch(url => url.includes("itunes")
      ? { body: { results: [itunes(1, "Kid A", "Radiohead")] } }
      : { body: { error: { type: "Exception", message: "Quota limit exceeded", code: 4 } } })

    const out = await searchAlbums("kid a")
    expect(out.failedSources).toEqual(["deezer"])
    expect(out.albums).toHaveLength(1)
  })

  it("throws SearchUnavailableError when every catalog fails", async () => {
    mockFetch(() => ({ status: -1 }))
    await expect(searchAlbums("anything")).rejects.toBeInstanceOf(SearchUnavailableError)
  })

  it("flags weak results for the extended catalog", async () => {
    mockFetch(url => url.includes("itunes")
      ? { body: { results: [itunes(1, "Dirty", "Somebody")] } }
      : { body: { data: [] } })
    expect((await searchAlbums("exmilitary")).needsExtended).toBe(true)
  })

  it("caches successful searches (normalized) but not partial ones", async () => {
    const fetchMock = mockFetch(url => url.includes("itunes")
      ? { body: { results: [itunes(1, "Kid A", "Radiohead")] } }
      : { body: { data: [] } })

    await searchAlbums("Kid A")
    expect(getCachedSearch("kid a")).toBeDefined()
    await searchAlbums("kid a ")
    expect(fetchMock).toHaveBeenCalledTimes(2) // one iTunes + one Deezer, no repeat

    mockFetch(url => url.includes("itunes") ? { status: 503 } : { body: { data: [] } })
    await searchAlbums("amnesiac")
    expect(getCachedSearch("amnesiac")).toBeUndefined()
  })
})

describe("fetchArtistAlbums", () => {
  it("lists studio albums newest first with editions collapsed", async () => {
    mockFetch(() => ({ body: { data: [
      { ...deezer(1, "OK Computer", "Radiohead"), release_date: "1997-05-21" },
      { ...deezer(2, "OK Computer (Remastered)", "Radiohead"), release_date: "2009-03-24" },
      { ...deezer(3, "Kid A", "Radiohead"), release_date: "2000-10-02" },
      { ...deezer(4, "Creep", "Radiohead", "single"), release_date: "1992-09-21" },
    ] } }))

    const albums = await fetchArtistAlbums({ id: 399, name: "Radiohead" })
    expect(albums.map(a => [a.id, a.title, a.year])).toEqual([
      ["dz:3", "Kid A", "2000"],
      ["dz:1", "OK Computer", "1997"],
    ])
  })
})

describe("searchExtended", () => {
  const mb = { "release-groups": [
    { id: "uuid-1", title: "Exmilitary", "primary-type": "Album", "first-release-date": "2011-04-25", "artist-credit": [{ name: "Death Grips" }] },
    { id: "uuid-2", title: "Exmilitary", "primary-type": "Single", "artist-credit": [{ name: "Someone" }] },
  ] }

  it("retries through MusicBrainz 503s", async () => {
    vi.useFakeTimers()
    let calls = 0
    mockFetch(() => (++calls < 3 ? { status: 503, headers: { "Retry-After": "1" } } : { body: mb }))
    const p = searchExtended("exmilitary")
    await vi.runAllTimersAsync()
    const albums = await p
    vi.useRealTimers()

    expect(calls).toBe(3)
    expect(albums.map(a => [a.id, a.artist, a.year])).toEqual([["uuid-1", "Death Grips", "2011"]])
  })

  it("throws ExtendedBusyError after repeated 503s", async () => {
    vi.useFakeTimers()
    mockFetch(() => ({ status: 503 }))
    const p = searchExtended("exmilitary")
    const assertion = expect(p).rejects.toBeInstanceOf(ExtendedBusyError)
    await vi.runAllTimersAsync()
    await assertion
    vi.useRealTimers()
  })
})
