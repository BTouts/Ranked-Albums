import { useState, useEffect, useMemo } from "react"
import type { Album } from "../types/Album"
import AlbumTile from "./AlbumTile"
import {
  searchExtended, fetchArtistAlbums, ExtendedBusyError, isAbortError,
  type SearchState, type SearchOutcome,
} from "../services/albumSearch"
import { albumKey, compact } from "../services/albumMatch"

type Props = {
  query: string
  onQueryChange: (q: string) => void
  search: SearchState
  onRetry: () => void
  onCompare: (album: Album) => void
  onAddMultiple?: (albums: Album[]) => void
  isRanked: (album: Album) => boolean
}

type Section<T> = { status: "idle" | "loading" | "done" | "busy" | "error"; albums: T[] }
const IDLE: Section<Album> = { status: "idle", albums: [] }

const GRID = "grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7 xl:grid-cols-8 gap-px bg-surface"
const PILL = "text-xs text-taupe/50 hover:text-taupe border border-white/8 hover:border-white/20 px-4 py-2 rounded-full transition-colors"
const LABEL = "text-taupe/40 text-xs tracking-widest uppercase"

function SkeletonGrid({ count = 8 }: { count?: number }) {
  return (
    <div className={GRID}>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="aspect-square bg-surface2 animate-pulse" />
      ))}
    </div>
  )
}

const SOURCE_NAMES = { itunes: "Apple Music", deezer: "Deezer", musicbrainz: "MusicBrainz" } as const

export default function SearchPage({ query, onQueryChange, search, onRetry, onCompare, onAddMultiple, isRanked }: Props) {
  const [extended, setExtended] = useState<Section<Album>>(IDLE)
  const [extendedAttempt, setExtendedAttempt] = useState(0)
  const [discography, setDiscography] = useState<Section<Album>>(IDLE)
  const [showDiscography, setShowDiscography] = useState(false)
  const [discographyAttempt, setDiscographyAttempt] = useState(0)
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const outcome: SearchOutcome | null = search.outcome
  const results = useMemo(() => outcome?.albums ?? [], [outcome])
  const settled = search.status === "done"
  const artist = outcome?.artist

  // New results → reset the secondary sections. Searching just the artist's
  // name ("radiohead") opens their discography right away.
  useEffect(() => {
    setExtended(IDLE)
    setExtendedAttempt(0)
    setDiscography(IDLE)
    setShowDiscography(!!artist && compact(query) === compact(artist.name))
    setSelected(new Set())
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset per result set, not per keystroke
  }, [outcome])

  // Extended catalog: runs automatically when the main search found no good
  // match, or when the user asks for it.
  const wantExtended = settled && !!outcome && (outcome.needsExtended || extendedAttempt > 0)
  useEffect(() => {
    if (!wantExtended) return
    const controller = new AbortController()
    setExtended({ status: "loading", albums: [] })
    searchExtended(query, controller.signal)
      .then(albums => setExtended({ status: "done", albums }))
      .catch(err => {
        if (isAbortError(err)) return
        if (!(err instanceof ExtendedBusyError)) console.error("Extended search failed:", err)
        setExtended({ status: err instanceof ExtendedBusyError ? "busy" : "error", albums: [] })
      })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- query is captured with the outcome
  }, [wantExtended, outcome, extendedAttempt])

  useEffect(() => {
    if (!showDiscography || !artist) return
    const controller = new AbortController()
    setDiscography({ status: "loading", albums: [] })
    fetchArtistAlbums(artist, controller.signal)
      .then(albums => setDiscography({ status: "done", albums }))
      .catch(err => {
        if (isAbortError(err)) return
        console.error("Discography failed:", err)
        setDiscography({ status: "error", albums: [] })
      })
    return () => controller.abort()
  }, [showDiscography, artist, discographyAttempt])

  // Secondary sections only show albums not already in the main results.
  const mainKeys = useMemo(() => new Set(results.map(albumKey)), [results])
  const moreByArtist = discography.albums.filter(a => !mainKeys.has(albumKey(a)))
  const extendedOnly = extended.albums.filter(a => !mainKeys.has(albumKey(a)))

  const allAlbums = [...results, ...moreByArtist, ...extendedOnly]

  const toggleSelect = (album: Album) => {
    if (isRanked(album)) return
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(album.id)) next.delete(album.id)
      else next.add(album.id)
      return next
    })
  }

  const handleAddSelected = () => {
    const toAdd = allAlbums.filter(a => selected.has(a.id))
    if (toAdd.length > 0) {
      onAddMultiple?.(toAdd)
      setSelectMode(false)
      setSelected(new Set())
    }
  }

  const renderGrid = (albums: Album[]) => (
    <div className={GRID}>
      {albums.map(album => {
        const added = isRanked(album)
        const isSelected = selected.has(album.id)
        return (
          <div key={album.id} className="relative">
            <AlbumTile
              album={album}
              onClick={added ? undefined : selectMode ? () => toggleSelect(album) : () => onCompare(album)}
              isAdded={added}
            />
            {selectMode && !added && isSelected && (
              <div className="absolute inset-0 bg-steel/30 pointer-events-none flex items-center justify-center">
                <div className="w-7 h-7 rounded-full bg-steel flex items-center justify-center">
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="2,6 5,9 10,3" />
                  </svg>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )

  const typing = query.trim().length >= 2
  const loading = search.status === "loading"

  return (
    <div className="flex flex-col gap-8">
      {/* Search bar — centered hero */}
      <div className="flex flex-col items-center gap-3 pt-6">
        <p className="text-taupe/60 text-xs tracking-widest uppercase">Search by album or artist</p>
        <div className="relative w-full max-w-2xl">
          <svg
            className="absolute left-5 top-1/2 -translate-y-1/2 text-taupe/50 pointer-events-none"
            width="18" height="18" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>

          <input
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            placeholder="Kendrick Lamar, Abbey Road, Radiohead…"
            className="w-full pl-13 pr-20 py-4 rounded-2xl bg-surface2 border border-white/8 text-cream text-lg placeholder-taupe/40 focus:outline-none focus:border-steel/60 focus:bg-surface transition-colors shadow-lg"
          />

          {loading && (
            <div
              aria-label="Searching"
              className="absolute right-12 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full border-2 border-taupe/20 border-t-steel animate-spin"
            />
          )}

          {query && (
            <button
              onClick={() => onQueryChange("")}
              aria-label="Clear search"
              className="absolute right-4 top-1/2 -translate-y-1/2 text-taupe/40 hover:text-taupe transition-colors"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Main results */}
      {!typing ? (
        <p className="text-taupe/30 text-sm text-center mt-8">Start typing to search…</p>
      ) : search.status === "error" ? (
        <div className="flex flex-col items-center gap-3 mt-8">
          <p className="text-taupe/50 text-sm text-center">{search.error}</p>
          <button onClick={onRetry} className={PILL}>Try again</button>
        </div>
      ) : !outcome ? (
        <SkeletonGrid count={16} />
      ) : (
        <div className={`flex flex-col gap-3 transition-opacity ${loading ? "opacity-50" : ""}`}>
          {results.length > 0 && onAddMultiple && (
            <div className="flex items-center justify-end">
              <button
                onClick={() => { setSelectMode(s => !s); setSelected(new Set()) }}
                className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                  selectMode
                    ? "border-steel text-steel bg-steel/10"
                    : "border-white/10 text-taupe/50 hover:border-white/20 hover:text-taupe"
                }`}
              >
                {selectMode ? "Cancel" : "Select multiple"}
              </button>
            </div>
          )}

          {results.length > 0 ? renderGrid(results) : (
            !loading && <p className="text-taupe/30 text-sm text-center mt-8">No matches on Apple Music or Deezer.</p>
          )}

          {outcome.failedSources.length > 0 && (
            <p className="text-taupe/30 text-xs text-center">
              {outcome.failedSources.map(s => SOURCE_NAMES[s]).join(" and ")} didn't respond, so results may be incomplete.{" "}
              <button onClick={onRetry} className="underline hover:text-taupe">Retry</button>
            </p>
          )}
        </div>
      )}

      {/* More by this artist */}
      {settled && artist && (
        <div className="flex flex-col gap-3">
          {!showDiscography ? (
            <div className="flex justify-center">
              <button onClick={() => setShowDiscography(true)} className={PILL}>
                See all albums by {artist.name}
              </button>
            </div>
          ) : discography.status === "loading" ? (
            <>
              <p className={`${LABEL} text-center`}>More by {artist.name}</p>
              <SkeletonGrid />
            </>
          ) : discography.status === "error" ? (
            <p className="text-taupe/30 text-xs text-center">
              Couldn't load {artist.name}'s albums.{" "}
              <button onClick={() => setDiscographyAttempt(n => n + 1)} className="underline hover:text-taupe">Retry</button>
            </p>
          ) : moreByArtist.length > 0 ? (
            <>
              <p className={`${LABEL} text-center`}>More by {artist.name}</p>
              {renderGrid(moreByArtist)}
            </>
          ) : discography.status === "done" ? (
            <p className="text-taupe/30 text-xs text-center">That's every album by {artist.name}.</p>
          ) : null}
        </div>
      )}

      {/* Extended catalog (MusicBrainz) */}
      {settled && (
        <div className="flex flex-col gap-3">
          {extended.status === "idle" ? (
            !wantExtended && (
              <div className="flex justify-center">
                <button onClick={() => setExtendedAttempt(n => n + 1)} className={PILL}>
                  Not seeing it? Search the extended catalog
                </button>
              </div>
            )
          ) : extended.status === "loading" ? (
            <>
              <p className={`${LABEL} text-center`}>Searching the extended catalog…</p>
              <SkeletonGrid />
            </>
          ) : extended.status === "busy" || extended.status === "error" ? (
            <div className="flex flex-col items-center gap-3">
              <p className="text-taupe/40 text-sm text-center">
                {extended.status === "busy"
                  ? "The extended catalog (MusicBrainz) is busy right now."
                  : "Couldn't reach the extended catalog."}
              </p>
              <button onClick={() => setExtendedAttempt(n => n + 1)} className={PILL}>Retry</button>
            </div>
          ) : extendedOnly.length > 0 ? (
            <>
              <p className={`${LABEL} text-center`}>From the extended catalog</p>
              {renderGrid(extendedOnly)}
            </>
          ) : (
            <p className="text-taupe/30 text-sm text-center">
              {results.length === 0 ? "No matches in the extended catalog either." : "Nothing else in the extended catalog."}
            </p>
          )}
        </div>
      )}

      {/* Select mode sticky add bar */}
      {selectMode && selected.size > 0 && (
        <div className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-40">
          <button
            onClick={handleAddSelected}
            className="flex items-center gap-2 px-6 py-3 rounded-full bg-steel text-white text-sm font-medium shadow-lg hover:bg-powder active:scale-95 transition-all"
          >
            Add {selected.size} album{selected.size !== 1 ? "s" : ""}
          </button>
        </div>
      )}
    </div>
  )
}
