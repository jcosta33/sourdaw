import {
    type Heads,
    getBackend,
    getHeads,
    getMissingDeps,
    save,
    saveIncremental,
    saveSince,
} from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';

import { type DocId, type DocumentBundle } from '../../models/CrdtDocumentTypes';
import { type EncodedIncremental } from '../../models/IncrementalPersistenceEncoding';
import { capturePersistenceIncrementals as captureIncrementals } from '../capturePersistenceIncrementals';

import { type WorkerResponse, crdtWorkerBridge } from './crdtWorkerBridge';
import { type RepositoryState } from './repositoryState';

function captureFullBundle(state: RepositoryState): { bundle: DocumentBundle; headsByDoc: Map<DocId, Heads> } {
    const bundle: DocumentBundle = new Map();
    const headsByDoc = new Map<DocId, Heads>();
    for (const [id, doc] of state.docs) {
        bundle.set(id, save(doc));
        headsByDoc.set(id, getBackend(doc).getHeads());
    }
    return { bundle, headsByDoc };
}

/** Serialize a single document to binary (full snapshot). */
function saveDoc(state: RepositoryState, id: DocId): Uint8Array | undefined {
    const doc = state.docs.get(id);
    if (!doc) {
        return undefined;
    }
    return save(doc);
}

/** Serialize only the changes since the last save/saveIncremental call. */
function saveDocIncremental(state: RepositoryState, id: DocId): Uint8Array | undefined {
    const doc = state.docs.get(id);
    if (!doc) {
        return undefined;
    }
    return saveIncremental(doc);
}

function capturePersistenceIncrementals(
    state: RepositoryState,
    exportFrontiers: ReadonlyMap<DocId, Heads>,
    signal: AbortSignal
): Promise<EncodedIncremental[]> {
    return captureIncrementals({
        documents: state.docs,
        exportFrontiers,
        request: (batch, requestSignal) =>
            crdtWorkerBridge.invokeWorker(
                { type: 'encodeIncrementals', documents: batch },
                { transfer: batch.map(({ seed }) => seed.buffer), signal: requestSignal }
            ),
        signal,
    });
}

/** Serialize all documents as a bundle. */
function saveAll(state: RepositoryState): DocumentBundle {
    return captureFullBundle(state).bundle;
}

/** Inspect one captured root document without installing it as live or worker-shadow state. */
async function inspectCheckpointRootMedia(
    state: RepositoryState,
    { rootBytes }: { rootBytes: Uint8Array }
): Promise<{ audioBufferIds: readonly string[] }> {
    const response = await crdtWorkerBridge.invokeWorker({ type: 'inspectCheckpointRootMedia', rootBytes });
    if (response.type !== 'checkpointRootMediaInspected') {
        throw new Error(
            `[AutomergeRepository] Unexpected worker response for inspectCheckpointRootMedia: ${response.type}`
        );
    }
    return { audioBufferIds: response.audioBufferIds };
}

/** Record the worker replica's per-document heads after installing its output. */
function captureWorkerShadowHeads(state: RepositoryState): void {
    const heads = new Map<DocId, Heads>();
    for (const [id, doc] of state.docs) {
        heads.set(id, getHeads(doc));
    }
    crdtWorkerBridge.writeCrdtWorkerShadowHeads(heads);
}

/**
 * CC-8 — `saveAll()` off the main thread.
 *
 * A live WASM `Doc` cannot cross `postMessage`, so the worker keeps its own
 * replica (seeded by `loadBundle`/`mergeBundle`, which already materialise
 * every document there). This ships only what the replica is missing —
 * `saveSince` deltas for documents it already holds, full saves for ones it
 * does not — and lets the worker run the expensive full encode.
 *
 * Persistence receives the exact captured frontier with these bytes;
 * generic exports retain their bundle-only contract.
 *
 * Failure semantics match `mergeBundle`: a worker crash, a stale replica or
 * an unexpected response degrades to the synchronous `saveAll()` with a
 * warning — never a silently missing save. Callers still receive a complete
 * bundle, and any downstream persistence failure surfaces unchanged.
 */
async function saveAllOffThread(state: RepositoryState): Promise<DocumentBundle> {
    return (await capturePersistenceBundle(state)).bundle;
}

async function capturePersistenceBundle(
    state: RepositoryState
): Promise<{ bundle: DocumentBundle; headsByDoc: Map<DocId, Heads> }> {
    const shadowHeads = crdtWorkerBridge.readCrdtWorkerShadowHeads();
    if (!shadowHeads) {
        return seedWorkerShadowFromMainThread(state);
    }

    const seeds: [string, Uint8Array][] = [];
    const deltas: [string, Uint8Array][] = [];
    const expectedHeads: [string, Heads][] = [];
    for (const [id, doc] of state.docs) {
        const heads = getHeads(doc);
        expectedHeads.push([id, heads]);
        const replicaHeads = shadowHeads.get(id);
        // A delta is only meaningful when the replica's heads are ancestors
        // of this document. `saveSince` does NOT report a violation: given
        // heads from an unrelated lineage it returns a delta anyway, which
        // the worker would `loadIncremental` onto the wrong replica and
        // silently merge two projects into one document. Checked here so
        // every lineage replacement — `createProject`, `insertDoc`, a
        // branch-switch `replaceDoc` — reseeds instead, without each
        // mutation site having to remember to invalidate.
        if (!replicaHeads || getMissingDeps(doc, replicaHeads).length > 0) {
            seeds.push([id, save(doc)]);
            continue;
        }
        deltas.push([id, saveSince(doc, replicaHeads)]);
    }
    const removedDocIds = Array.from(shadowHeads.keys()).filter((id) => !state.docs.has(id));

    let response: WorkerResponse;
    try {
        response = await crdtWorkerBridge.invokeWorker({
            type: 'compactShadow',
            seeds,
            deltas,
            removedDocIds,
            expectedHeads,
        });
    } catch (error) {
        logger.warn('[AutomergeRepository] CRDT worker failed, falling back to synchronous full save:', error);
        return captureFullBundle(state);
    }

    if (response.type === 'compactStale') {
        logger.warn('[AutomergeRepository] CRDT worker replica is stale, saving on the main thread:', {
            reason: response.reason,
        });
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
        return captureFullBundle(state);
    }
    if (response.type !== 'compacted') {
        logger.warn('[AutomergeRepository] Unexpected CRDT worker response for compactShadow:', response.type);
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
        return captureFullBundle(state);
    }

    crdtWorkerBridge.writeCrdtWorkerShadowHeads(new Map<DocId, Heads>(expectedHeads));
    return { bundle: new Map<DocId, Uint8Array>(response.bundle), headsByDoc: new Map(expectedHeads) };
}

/**
 * No trustworthy replica: encode here (unavoidable) and hand the same bytes
 * to the worker so the next compaction can run off-thread. The reseed is
 * fire-and-forget — the caller's bundle never waits on it.
 */
function seedWorkerShadowFromMainThread(state: RepositoryState): {
    bundle: DocumentBundle;
    headsByDoc: Map<DocId, Heads>;
} {
    const captured = captureFullBundle(state);
    const { bundle, headsByDoc } = captured;

    crdtWorkerBridge
        .invokeWorker({ type: 'loadBundle', bundle: Array.from(bundle.entries()), retainShadow: true })
        .then((response) => {
            if (response.type === 'loaded') {
                crdtWorkerBridge.writeCrdtWorkerShadowHeads(headsByDoc);
            }
            return null;
        })
        .catch((error: unknown) => {
            logger.warn('[AutomergeRepository] Failed to seed the CRDT worker replica:', error);
            return null;
        });

    return captured;
}

export function createPersistenceCapture(state: RepositoryState) {
    return {
        publicOperations: {
            saveDoc: (id: DocId): Uint8Array | undefined => saveDoc(state, id),
            saveDocIncremental: (id: DocId): Uint8Array | undefined => saveDocIncremental(state, id),
            capturePersistenceIncrementals: (
                exportFrontiers: ReadonlyMap<DocId, Heads>,
                signal: AbortSignal
            ): Promise<EncodedIncremental[]> => capturePersistenceIncrementals(state, exportFrontiers, signal),
            saveAll: (): DocumentBundle => saveAll(state),
            inspectCheckpointRootMedia: (input: {
                rootBytes: Uint8Array;
            }): Promise<{ audioBufferIds: readonly string[] }> => inspectCheckpointRootMedia(state, input),
            saveAllOffThread: (): Promise<DocumentBundle> => saveAllOffThread(state),
            capturePersistenceBundle: (): Promise<{ bundle: DocumentBundle; headsByDoc: Map<DocId, Heads> }> =>
                capturePersistenceBundle(state),
        },
        captureWorkerShadowHeads: (): void => captureWorkerShadowHeads(state),
    };
}
