import { type Doc, type Heads, clone, getHeads, load, merge, save } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';

import { type DocId, type DocumentBundle, type MergeResult, DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { parseCrdtBundleSync } from '../parseCrdtBundleSync';
import { settleMergedDuplicateClipIds } from '../settleMergedDuplicateClipIds';

import { crdtWorkerBridge } from './crdtWorkerBridge';
import { type RepositoryState, repositoryState } from './repositoryState';
import { type AnyDoc, type DecodedBundle } from './types';

export type MergeBundleOptions = {
    shouldCommit?: () => boolean;
};

export type LoadAllInput = {
    bundle: DocumentBundle;
    shouldCommit?: () => boolean;
    onInstalled?: (headsByDoc: Map<DocId, Heads>, unreadableDocIds?: readonly DocId[]) => void;
    allowUnreadableNonRoot?: boolean;
    preservesLivePlayback?: boolean;
    /**
     * When paired with preservesLivePlayback, continuity is reported only when
     * the installed root's history is contained in this captured root's history.
     */
    preservedRoot?: Doc<unknown>;
};

type PersistenceDependencies = {
    readonly saveAll: () => DocumentBundle;
    readonly captureWorkerShadowHeads: () => void;
};

type LoadContext = {
    readonly state: RepositoryState;
    readonly persistence: PersistenceDependencies;
};

type InstallPreparedOptions = {
    onInstalled?: (headsByDoc: Map<DocId, Heads>, unreadableDocIds?: readonly DocId[]) => void;
    preservesLivePlayback?: boolean;
    preservedRoot?: Doc<unknown>;
};

function rootIsWithinPreservedHistory(root: Doc<unknown>, capturedRoot: Doc<unknown>): boolean {
    const capturedHeads = getHeads(capturedRoot);
    const mergedHeads = getHeads(merge(clone(capturedRoot), clone(root)));
    return mergedHeads.length === capturedHeads.length && mergedHeads.every((head) => capturedHeads.includes(head));
}

type WorkerMergeResult = {
    readonly compacted: [string, Uint8Array][];
    readonly mergedDocIds: string[];
    readonly newDocIds: string[];
};

type InstalledWorkerMerge = {
    readonly installedAny: boolean;
    readonly installedNew: boolean;
    readonly touchedRoot: boolean;
};

type WorkerMergeOutcome =
    | { readonly kind: 'merged'; readonly result: MergeResult }
    | { readonly kind: 'retry' }
    | { readonly kind: 'fallback' }
    | { readonly kind: 'cancelled' };

function createMissingRootError(): Error {
    return new Error('[AutomergeRepository] Non-empty bundle is missing the exact root document');
}

function createDocumentIdentityChangedError(): Error {
    return new Error('[AutomergeRepository] Document identity changed during merge; retry from fresh state');
}

function createRepositoryChangedDuringLoadError(): Error {
    return new Error('[AutomergeRepository] Repository changed during load; retry from fresh state');
}

function emptyMergeResult(): MergeResult {
    return { mergedDocIds: [], newDocIds: [] };
}

function isCommitRefused(shouldCommit: (() => boolean) | undefined): boolean {
    return shouldCommit?.() === false;
}

function rollbackFailedWorkerMerge(context: LoadContext, installed: InstalledWorkerMerge): void {
    if (installed.installedAny) {
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
        if (installed.installedNew) {
            repositoryState.markDocumentIdentityMutation(context.state);
        } else {
            repositoryState.markMutation(context.state);
        }
    }
    if (installed.touchedRoot) {
        repositoryState.notifyRootInstallation(context.state);
    }
    if (installed.installedAny) {
        repositoryState.notifyListeners(context.state);
    }
}

function installWorkerCompactedDocuments(
    context: LoadContext,
    compacted: readonly [string, Uint8Array][],
    newIds: ReadonlySet<string>
): boolean {
    let installedAny = false;
    let installedNew = false;
    let installedRoot = false;
    let touchedRoot = false;
    try {
        for (const [id, bytes] of compacted) {
            context.state.docs.set(id, load<AnyDoc>(bytes));
            installedAny = true;
            if (newIds.has(id)) {
                installedNew = true;
            }
            if (id === context.state.rootId) {
                touchedRoot = true;
                if (!installedRoot && newIds.has(id)) {
                    repositoryState.markRootIdentityMutation();
                    installedRoot = true;
                }
            }
        }
    } catch (error) {
        rollbackFailedWorkerMerge(context, { installedAny, installedNew, touchedRoot });
        throw error;
    }
    return touchedRoot;
}

function installWorkerMerge(
    context: LoadContext,
    compacted: readonly [string, Uint8Array][],
    newDocIds: readonly string[]
): void {
    const newIds = new Set(newDocIds);
    const touchedRoot = installWorkerCompactedDocuments(context, compacted, newIds);
    // The worker's `mergeBundle` kept the merged documents as its
    // replica, and those are exactly the documents just installed.
    context.persistence.captureWorkerShadowHeads();
    if (newDocIds.length > 0) {
        repositoryState.markDocumentIdentityMutation(context.state);
    } else {
        repositoryState.markMutation(context.state);
    }
    if (touchedRoot) {
        repositoryState.notifyRootInstallation(context.state);
    }
}

function rollbackFailedSyncMerge(context: LoadContext, result: MergeResult, touchedRoot: boolean): void {
    crdtWorkerBridge.clearCrdtWorkerShadowHeads();
    if (result.newDocIds.length > 0) {
        repositoryState.markDocumentIdentityMutation(context.state);
    } else if (result.mergedDocIds.length > 0) {
        repositoryState.markMutation(context.state);
    }
    if (touchedRoot) {
        repositoryState.notifyRootInstallation(context.state);
    }
    if (result.mergedDocIds.length > 0 || result.newDocIds.length > 0) {
        repositoryState.notifyListeners(context.state);
    }
}

function mergeBundleEntries(context: LoadContext, bundle: DocumentBundle, result: MergeResult): boolean {
    let touchedRoot = false;
    try {
        for (const [id, bytes] of bundle) {
            const incoming = load<AnyDoc>(bytes);
            const local = context.state.docs.get(id);
            if (local) {
                // Bare merge() is deliberate — no load(save()) round-trip.
                // Automerge v3 merge() already returns a canonical doc: the
                // "fix 4: misdiagnosed" block in
                // __tests__/automergeRepository.transact.spec.ts pins that
                // save(merge(...)) is byte-identical to the worker path's
                // compacted output (the worker's save→load exists only because
                // a live WASM Doc cannot cross postMessage). mergeRemoteDoc
                // relies on the same property.
                context.state.docs.set(id, settleMergedDuplicateClipIds(merge(local, incoming)));
                result.mergedDocIds.push(id);
            } else {
                context.state.docs.set(id, incoming);
                result.newDocIds.push(id);
                if (id === context.state.rootId) {
                    repositoryState.markRootIdentityMutation();
                }
            }
            if (id === context.state.rootId) {
                touchedRoot = true;
            }
        }
    } catch (error) {
        rollbackFailedSyncMerge(context, result, touchedRoot);
        throw error;
    }
    return touchedRoot;
}

/** Synchronous fallback for mergeBundle (used when worker is unavailable). */
function mergeBundleSync(context: LoadContext, bundle: DocumentBundle): MergeResult {
    const result: MergeResult = { mergedDocIds: [], newDocIds: [] };
    const touchedRoot = mergeBundleEntries(context, bundle, result);

    if (bundle.size > 0) {
        if (result.newDocIds.length > 0) {
            repositoryState.markDocumentIdentityMutation(context.state);
        } else {
            repositoryState.markMutation(context.state);
        }
    }
    if (touchedRoot) {
        repositoryState.notifyRootInstallation(context.state);
    }
    repositoryState.notifyListeners(context.state);
    return result;
}

/**
 * Decode a bundle without mutating the repository.
 *
 * Heavy WASM parsing (load + loadIncremental loops) runs in
 * crdtWorker.ts. The worker returns compacted binaries; main thread calls
 * load() once per doc (fast — no incremental chain to replay).
 *
 * `retainShadow` tells the worker to keep the decoded documents as its
 * replica for `compactShadow` (CC-8). Only pass it when the caller is about
 * to install this bundle as repository state — decoding a foreign bundle
 * (merge input, validation) must leave the replica alone.
 */
async function decodeAll(
    bundle: DocumentBundle,
    { retainShadow, allowUnreadableNonRoot }: { retainShadow: boolean; allowUnreadableNonRoot?: boolean }
): Promise<DecodedBundle> {
    let compacted: [string, Uint8Array][];
    let rootId: string;
    let documents: Map<DocId, Doc<AnyDoc>>;
    let unreadableDocIds: readonly DocId[] | undefined;
    let decodedByWorker = false;

    if (retainShadow) {
        // The replica is about to be overwritten; nothing recorded about
        // the previous one survives, whether or not this load commits.
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
    }

    try {
        const response = await crdtWorkerBridge.invokeWorker({
            type: 'loadBundle',
            bundle: Array.from(bundle.entries()),
            retainShadow,
            allowUnreadableNonRoot,
        });
        if (response.type !== 'loaded') {
            throw new Error('Unexpected worker response type');
        }
        compacted = response.compacted;
        rootId = response.rootId;
        unreadableDocIds = response.unreadableDocIds;
        documents = new Map<DocId, Doc<AnyDoc>>();
        for (const [id, bytes] of compacted) {
            documents.set(id, load<AnyDoc>(bytes));
        }
        decodedByWorker = retainShadow;
    } catch (error) {
        // Worker unavailable — fall back to synchronous parsing on main thread.
        logger.warn('[AutomergeRepository] CRDT worker failed, falling back to synchronous load:', error);
        const parsed = parseCrdtBundleSync(bundle, { allowUnreadableNonRoot });
        documents = parsed.documents;
        rootId = parsed.rootId;
        unreadableDocIds = parsed.unreadableDocIds;
    }

    if (unreadableDocIds && unreadableDocIds.length > 0) {
        return { documents, rootId, decodedByWorker, unreadableDocIds };
    }
    return { documents, rootId, decodedByWorker };
}

/** Validate a bundle with the same decode path used by project loading. */
async function validateAll({ bundle }: { bundle: DocumentBundle }): Promise<boolean> {
    return (await prepareLoad({ bundle })) !== null;
}

/** Decode a bundle without mutating the repository or worker shadow replica. */
async function prepareLoad({ bundle }: { bundle: DocumentBundle }): Promise<DecodedBundle | null> {
    if (bundle.size === 0) {
        return null;
    }
    const decoded = await decodeAll(bundle, { retainShadow: false });
    if (!decoded.documents.has(DOC_PREFIX_ROOT)) {
        throw createMissingRootError();
    }
    return decoded;
}

/** Synchronously install a previously decoded bundle as repository state. */
function installPrepared(
    context: LoadContext,
    decoded: DecodedBundle,
    { onInstalled, preservesLivePlayback, preservedRoot }: InstallPreparedOptions = {}
): void {
    if (!decoded.documents.has(DOC_PREFIX_ROOT)) {
        throw createMissingRootError();
    }
    if (!decoded.decodedByWorker) {
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
    }
    context.state.docs = decoded.documents;
    context.state.rootId = decoded.rootId;
    repositoryState.markRootIdentityMutation();
    if (decoded.decodedByWorker) {
        context.persistence.captureWorkerShadowHeads();
    }
    repositoryState.markDocumentIdentityMutation(context.state);
    if (onInstalled) {
        onInstalled(
            new Map(Array.from(decoded.documents, ([id, document]) => [id, getHeads(document)])),
            decoded.unreadableDocIds
        );
    }
    const root = context.state.docs.get(context.state.rootId);
    const preserves =
        preservesLivePlayback === true &&
        root !== undefined &&
        preservedRoot !== undefined &&
        rootIsWithinPreservedHistory(root, preservedRoot);
    if (preserves) {
        repositoryState.notifyRootInstallation(context.state, {
            kind: 'installed',
            document: root,
            preservesLivePlayback: true,
        });
    } else {
        repositoryState.notifyRootInstallation(context.state);
    }
    repositoryState.notifyListeners(context.state);
}

/** Load all documents from a bundle, replacing current state. */
async function loadAll(context: LoadContext, input: LoadAllInput): Promise<boolean> {
    const { bundle, shouldCommit, onInstalled, allowUnreadableNonRoot, preservesLivePlayback, preservedRoot } = input;
    if (bundle.size === 0) {
        return false;
    }
    const initialMutationEpoch = context.state.mutationEpoch;
    const initialDocumentIdentityEpoch = context.state.documentIdentityEpoch;
    let decoded: DecodedBundle;
    try {
        decoded = await decodeAll(bundle, { retainShadow: true, allowUnreadableNonRoot });
    } catch (error) {
        if (isCommitRefused(shouldCommit)) {
            return false;
        }
        throw error;
    }
    if (isCommitRefused(shouldCommit)) {
        return false;
    }
    if (
        context.state.mutationEpoch !== initialMutationEpoch ||
        context.state.documentIdentityEpoch !== initialDocumentIdentityEpoch
    ) {
        throw createRepositoryChangedDuringLoadError();
    }
    installPrepared(context, decoded, { onInstalled, preservesLivePlayback, preservedRoot });
    return true;
}

async function requestWorkerMerge(current: DocumentBundle, incoming: DocumentBundle): Promise<WorkerMergeResult> {
    const response = await crdtWorkerBridge.invokeWorker({
        type: 'mergeBundle',
        current: Array.from(current.entries()),
        incoming: Array.from(incoming.entries()),
    });
    if (response.type !== 'merged') {
        throw new Error('Unexpected worker response type');
    }
    return {
        compacted: response.compacted,
        mergedDocIds: response.mergedDocIds,
        newDocIds: response.newDocIds,
    };
}

async function attemptWorkerMerge(
    context: LoadContext,
    incoming: DocumentBundle,
    shouldCommit: (() => boolean) | undefined
): Promise<WorkerMergeOutcome> {
    const current = context.persistence.saveAll();
    const capturedMutationEpoch = context.state.mutationEpoch;
    const capturedDocumentIdentityEpoch = context.state.documentIdentityEpoch;

    let merged: WorkerMergeResult;
    try {
        merged = await requestWorkerMerge(current, incoming);
    } catch (error) {
        logger.warn('[AutomergeRepository] CRDT worker failed, falling back to synchronous merge:', error);
        if (isCommitRefused(shouldCommit)) {
            return { kind: 'cancelled' };
        }
        if (context.state.documentIdentityEpoch !== capturedDocumentIdentityEpoch) {
            throw createDocumentIdentityChangedError();
        }
        return { kind: 'fallback' };
    }

    if (isCommitRefused(shouldCommit)) {
        return { kind: 'cancelled' };
    }
    if (context.state.documentIdentityEpoch !== capturedDocumentIdentityEpoch) {
        throw createDocumentIdentityChangedError();
    }
    if (context.state.mutationEpoch !== capturedMutationEpoch) {
        return { kind: 'retry' };
    }
    installWorkerMerge(context, merged.compacted, merged.newDocIds);
    repositoryState.notifyListeners(context.state);
    return { kind: 'merged', result: { mergedDocIds: merged.mergedDocIds, newDocIds: merged.newDocIds } };
}

async function mergeNormalizedBundle(
    context: LoadContext,
    incoming: DocumentBundle,
    shouldCommit: (() => boolean) | undefined
): Promise<MergeResult> {
    while (!isCommitRefused(shouldCommit)) {
        const outcome = await attemptWorkerMerge(context, incoming, shouldCommit);
        if (outcome.kind === 'merged') {
            return outcome.result;
        }
        if (outcome.kind === 'cancelled') {
            return emptyMergeResult();
        }
        if (outcome.kind === 'retry') {
            continue;
        }
        return mergeBundleSync(context, incoming);
    }
    return emptyMergeResult();
}

/**
 * Merge an external bundle into current state.
 * Documents with matching IDs are merged; new documents are inserted.
 *
 * Heavy WASM parsing runs in crdtWorker.ts. The current in-memory docs are
 * serialised once (save — fast), sent to the worker alongside the
 * incoming bundle, then the worker returns merged compacted binaries.
 */
async function mergeBundle(
    context: LoadContext,
    bundle: DocumentBundle,
    { shouldCommit }: MergeBundleOptions = {}
): Promise<MergeResult> {
    const initialDocumentIdentityEpoch = context.state.documentIdentityEpoch;
    const decodedIncoming = await decodeAll(bundle, { retainShadow: false });
    if (isCommitRefused(shouldCommit)) {
        return emptyMergeResult();
    }
    if (context.state.documentIdentityEpoch !== initialDocumentIdentityEpoch) {
        throw createDocumentIdentityChangedError();
    }
    const normalizedIncoming: DocumentBundle = new Map();
    for (const [id, doc] of decodedIncoming.documents) {
        normalizedIncoming.set(id, save(doc));
    }
    return mergeNormalizedBundle(context, normalizedIncoming, shouldCommit);
}

export function createLoadMerge(state: RepositoryState, persistence: PersistenceDependencies) {
    const context: LoadContext = { state, persistence };
    return {
        validateAll: (input: { bundle: DocumentBundle }): Promise<boolean> => validateAll(input),
        prepareLoad: (input: { bundle: DocumentBundle }): Promise<DecodedBundle | null> => prepareLoad(input),
        installPrepared: (
            decoded: DecodedBundle,
            onInstalled?: (headsByDoc: Map<DocId, Heads>, unreadableDocIds?: readonly DocId[]) => void,
            preservesLivePlayback?: boolean
        ): void => installPrepared(context, decoded, { onInstalled, preservesLivePlayback }),
        loadAll: (input: LoadAllInput): Promise<boolean> => loadAll(context, input),
        mergeBundle: (bundle: DocumentBundle, options: MergeBundleOptions = {}): Promise<MergeResult> =>
            mergeBundle(context, bundle, options),
    };
}
