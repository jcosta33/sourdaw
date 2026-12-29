import { type Doc, type Heads, type SyncState, clone, getMissingDeps, hasHeads, merge } from '@automerge/automerge';

/** A delivery's document that holds changes whose dependencies have not arrived. */
type WaitingDocument = {
    document: Doc<unknown>;
    /** The live heads it was held on. */
    liveHeads: Heads;
};

/** What one peer's exchange of one document has reached. Both parts are dropped together. */
export type PeerSyncChannel = {
    syncState: SyncState;
    waiting?: WaitingDocument;
};

function awaitsDependencies(document: Doc<unknown>): boolean {
    return getMissingDeps(document, []).length > 0;
}

/**
 * The document the channel's next message is read against and generated from.
 * A waiting copy takes the live changes, never the reverse: a merge leaves the
 * source's waiting changes behind.
 */
function channelDocument(live: Doc<unknown>, channel: PeerSyncChannel | undefined): Doc<unknown> {
    const waiting = channel?.waiting;
    // A live document that has lost those heads was switched to another line of
    // history, and merging the copy would bring the old one back.
    if (!waiting || !hasHeads(live, waiting.liveHeads)) {
        return live;
    }
    return merge(clone(waiting.document), live);
}

export const peerSyncChannel = { awaitsDependencies, channelDocument };
