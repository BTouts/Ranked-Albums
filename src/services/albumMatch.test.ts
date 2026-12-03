import { describe, it, expect } from "vitest"
import { norm, cleanTitle, albumKey, scoreCandidate, rankCandidates } from "./albumMatch"

describe("norm", () => {
  it("strips accents, case, and punctuation", () => {
    expect(norm("Björk")).toBe("bjork")
    expect(norm("Ágætis byrjun")).toBe("agaetis byrjun")
    expect(norm("good kid, m.A.A.d city")).toBe("good kid maad city")
    expect(norm("Carrie & Lowell")).toBe("carrie and lowell")
  })
})

describe("cleanTitle / albumKey", () => {
  it("drops edition labels", () => {
    expect(cleanTitle("Abbey Road (Remastered)")).toBe("Abbey Road")
    expect(cleanTitle("Stranger in the Alps (Deluxe Edition)")).toBe("Stranger in the Alps")
    expect(cleanTitle("Weezer (Blue Album)")).toBe("Weezer (Blue Album)")
  })

  it("treats the same album from different catalogs as one", () => {
    expect(albumKey({ artist: "ROSALÍA", title: "EL MAL QUERER" }))
      .toBe(albumKey({ artist: "Rosalía", title: "El Mal Querer" }))
    expect(albumKey({ artist: "The Beatles", title: "Abbey Road (Remastered)" }))
      .toBe(albumKey({ artist: "The Beatles", title: "Abbey Road" }))
    expect(albumKey({ artist: "Radiohead", title: "Kid A" }))
      .not.toBe(albumKey({ artist: "Radiohead", title: "Kid A Mnesia" }))
  })
})

describe("scoreCandidate", () => {
  const kidA = { artist: "Radiohead", title: "Kid A", rank: 0 }

  it("tolerates typos and partially typed words", () => {
    expect(scoreCandidate("radiohed kid a", kidA).coverage).toBeGreaterThan(0.85)
    expect(scoreCandidate("radiohead ki", kidA).coverage).toBeGreaterThan(0.85)
    expect(scoreCandidate("mf doom mm food", { artist: "MF DOOM", title: "MM..FOOD", rank: 0 }).coverage).toBeGreaterThan(0.85)
  })

  it("reports low coverage when the album isn't there", () => {
    expect(scoreCandidate("exmilitary", { artist: "JPEGMAFIA", title: "LP!", rank: 0 }).coverage).toBeLessThan(0.5)
  })

  it("buries karaoke/tribute albums", () => {
    const real = scoreCandidate("ok computer", { artist: "Radiohead", title: "OK Computer", rank: 3 })
    const tribute = scoreCandidate("ok computer", { artist: "Vitamin String Quartet", title: "OK Computer", rank: 0 })
    expect(real.score).toBeGreaterThan(tribute.score)
  })

  it("buries other artists' covers of the searched artist, but not the artist's own piano album", () => {
    const real = scoreCandidate("radiohead", { artist: "Radiohead", title: "Hail to the Thief", rank: 10 })
    const cover = scoreCandidate("radiohead", { artist: "Magical Piano Player", title: "Radiohead Piano Renditions", rank: 3 })
    expect(real.score).toBeGreaterThan(cover.score)
    const own = scoreCandidate("chilly gonzales solo piano", { artist: "Chilly Gonzales", title: "Solo Piano", rank: 0 })
    expect(own.score).toBeGreaterThan(4)
  })

  it("prefers the artist over an album titled after them", () => {
    const real = scoreCandidate("radiohead", { artist: "Radiohead", title: "In Rainbows", rank: 2 })
    const namesake = scoreCandidate("radiohead", { artist: "Anchor + Bell", title: "Radiohead", rank: 15 })
    expect(real.score).toBeGreaterThan(namesake.score)
  })
})

describe("rankCandidates", () => {
  it("collapses editions and cross-catalog copies, keeping the preferred identity", () => {
    const ranked = rankCandidates(
      "abbey road",
      [
        { id: "dz:1", source: "deezer", artist: "The Beatles", title: "Abbey Road", rank: 0 },
        { id: "123", source: "itunes", artist: "The Beatles", title: "Abbey Road (Remastered)", rank: 0 },
        { id: "dz:2", source: "deezer", artist: "The Beatles", title: "Abbey Road (Super Deluxe Edition)", rank: 1 },
      ],
      (a, b) => (a.source === "itunes" ? a : b.source === "itunes" ? b : a),
    )
    expect(ranked).toHaveLength(1)
    expect(ranked[0].id).toBe("123")
    expect(ranked[0].corroborated).toBe(true)
  })
})
