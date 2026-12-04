/**
 * Read seams for the buffer ids the runtime cache must answer for.
 *
 * Scheduling and offline renders read PCM synchronously from the runtime
 * cache, so its LRU must never evict a buffer a clip or frozen track still
 * plays. A project load pins only the ids it loaded; a take recorded, a file
 * imported or a bounce made later in the session is referenced without being
 * pinned, and enough unrelated cache writes (the first-launch factory seed
 * alone caches more than the cap) would otherwise evict it and leave the clip
 * silent in playback and export. The live reader answers for those, and for a
 * buffer cached before anything places it (a prepared stem import its agent
 * run still owns).
 *
 * A buffer only undo or redo can bring back is different: nothing plays it
 * until the replay lands, and the history that names it has no cap. The
 * history reader names those ids so the cache keeps each one until its PCM is
 * durably stored, and lets it go after that: the replay rehydrates it from
 * storage before it applies.
 *
 * The references live in the arrangement, the undo history and the agent runs,
 * none of which this store imports, so the composition root
 * (`#/app/initAudioBufferCacheAccess`) fills both readers before the first
 * render. Reading one before it is filled throws rather than answering an
 * empty set, which would let the LRU evict a buffer a clip still plays.
 */
export type LiveAudioBufferReferenceReader = () => Iterable<string>;

let liveReader: LiveAudioBufferReferenceReader | null = null;
let historyReader: LiveAudioBufferReferenceReader | null = null;

function unregisteredReferencesError(reader: string, references: string): Error {
    return new Error(
        `${reader}: ${references} audio buffer references are not registered; call initAudioBufferCacheAccess() from #/app/initAudioBufferCacheAccess (main.tsx does this before the first render)`
    );
}

/** Fills the live reader, replacing any earlier one. */
export function setLiveAudioBufferReferenceReader(next: LiveAudioBufferReferenceReader): void {
    liveReader = next;
}

/** Fills the history reader, replacing any earlier one. */
export function setHistoryAudioBufferReferenceReader(next: LiveAudioBufferReferenceReader): void {
    historyReader = next;
}

export function readLiveAudioBufferReferences(): ReadonlySet<string> {
    if (liveReader === null) {
        throw unregisteredReferencesError('readLiveAudioBufferReferences', 'live');
    }
    return new Set(liveReader());
}

export function readHistoryAudioBufferReferences(): ReadonlySet<string> {
    if (historyReader === null) {
        throw unregisteredReferencesError('readHistoryAudioBufferReferences', 'history');
    }
    return new Set(historyReader());
}
