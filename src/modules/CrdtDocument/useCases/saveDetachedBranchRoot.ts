import { save as saveDoc, type Doc } from '@automerge/automerge';

import { createBranchError } from '../errors/BranchError';
import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { getPersistedBaseDocId, type UnreadableStoredDocument } from '../models/UnreadableStoredDocument';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import {
    loadPersistenceSnapshotFromIdb,
    type CrdtPersistenceSnapshot,
} from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { saveAllToIdb } from '../repositories/crdtPersistence/saveAllToIdb';
import { branchStore } from '../stores/branchStore';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { durableBranchDoc } from './loadDurableDocWithIncrementals';
import { storedProjectSnapshot } from './storedProjectSnapshot';

export type DetachedRootTarget = {
    branchId: string;
    docId: DocId;
    branchName: string;
    needsListRegistration: boolean;
    wasCreated: boolean;
    notifiedDurableLineage: string | null;
};

export type SaveDetachedBranchRootInput = {
    localRoot: Doc<unknown>;
    localBranchId: string;
    fallbackBranchName?: string;
    expectedEpoch?: string;
    existingTarget: DetachedRootTarget | null;
    initialSnapshot?: CrdtPersistenceSnapshot | null;
    signal?: AbortSignal;
    shouldCommit: () => boolean;
    onTargetResolved?: (target: DetachedRootTarget) => void;
};

export type SaveDetachedBranchRootResult =
    | {
          status: 'reunited';
          wrote: boolean;
          authority: CrdtPersistenceAuthority;
          bundle: DocumentBundle;
          unreadableRecords?: ReadonlyMap<string, unknown>;
          unreadableDocuments?: readonly UnreadableStoredDocument[];
          mergedHeads: string[];
          remoteBytesToMerge?: Uint8Array;
      }
    | {
          status: 'saved';
          wrote: boolean;
          authority: CrdtPersistenceAuthority;
          bundle: DocumentBundle;
          unreadableRecords?: ReadonlyMap<string, unknown>;
          unreadableDocuments?: readonly UnreadableStoredDocument[];
          target: DetachedRootTarget;
          mergedHeads: string[];
          remoteBytesToMerge?: Uint8Array;
      }
    | {
          status: 'unrecoverable-lineage-conflict';
          localRootLineage: string;
          durableRootLineage: string;
      }
    | {
          status: 'superseded';
      };

function createRecoveryBranchTarget({
    localBranchId,
    fallbackBranchName,
    notifiedDurableLineage,
}: {
    localBranchId: string;
    fallbackBranchName?: string;
    notifiedDurableLineage: string | null;
}): DetachedRootTarget {
    if (branchStateAuthority.isListOwnedElsewhere()) {
        throw createBranchError(
            'Another session or project reset owns the branch list; your edits will be saved when it finishes.'
        );
    }

    const savedBranchId = crypto.randomUUID();
    const oldName =
        fallbackBranchName ?? branchStore.value?.branches.find((branch) => branch.branchId === localBranchId)?.name;
    const branchName = oldName ? `${oldName} (recovered)` : 'Recovered branch';
    return {
        branchId: savedBranchId,
        docId: `branch_${savedBranchId}`,
        branchName,
        needsListRegistration: true,
        wasCreated: true,
        notifiedDurableLineage,
    };
}

function resolveStoredDetachedTarget({
    storedBranches,
    localBranchId,
    fallbackBranchName,
    existingTarget,
    notifiedDurableLineage,
}: {
    storedBranches: readonly { branchId: string; rootDocId: DocId; name: string }[];
    localBranchId: string;
    fallbackBranchName?: string;
    existingTarget: DetachedRootTarget | null;
    notifiedDurableLineage: string | null;
}): DetachedRootTarget {
    if (existingTarget?.wasCreated) {
        const registered = storedBranches.find((branch) => branch.branchId === existingTarget.branchId);
        if (registered && registered.rootDocId !== DOC_PREFIX_ROOT) {
            return {
                branchId: registered.branchId,
                docId: registered.rootDocId,
                branchName: registered.name,
                needsListRegistration: false,
                wasCreated: true,
                notifiedDurableLineage,
            };
        }
        return { ...existingTarget, needsListRegistration: true };
    }

    const existing = storedBranches.find((branch) => branch.branchId === localBranchId);
    if (existing && existing.rootDocId !== DOC_PREFIX_ROOT) {
        return {
            branchId: existing.branchId,
            docId: existing.rootDocId,
            branchName: existing.name,
            needsListRegistration: false,
            wasCreated: existingTarget?.wasCreated ?? false,
            notifiedDurableLineage,
        };
    }

    return createRecoveryBranchTarget({ localBranchId, fallbackBranchName, notifiedDurableLineage });
}

function resolveDetachedTarget({
    localBranchId,
    fallbackBranchName,
    existingTarget,
    durableBundle,
}: {
    localBranchId: string;
    fallbackBranchName?: string;
    existingTarget: DetachedRootTarget | null;
    durableBundle: DocumentBundle;
}): DetachedRootTarget | null {
    const storedState = branchStateAuthority.readStoredState();
    const notifiedDurableLineage = existingTarget?.notifiedDurableLineage ?? null;

    if (storedState !== null) {
        return resolveStoredDetachedTarget({
            storedBranches: storedState.branches,
            localBranchId,
            fallbackBranchName,
            existingTarget,
            notifiedDurableLineage,
        });
    }

    const candidateDocId = `branch_${localBranchId}`;
    if (durableBundle.has(candidateDocId)) {
        return {
            branchId: localBranchId,
            docId: candidateDocId,
            branchName: fallbackBranchName ?? localBranchId,
            needsListRegistration: false,
            wasCreated: false,
            notifiedDurableLineage,
        };
    }

    return null;
}

type StepOutcome =
    { kind: 'done'; result: SaveDetachedBranchRootResult } | { kind: 'retry'; snapshot: CrdtPersistenceSnapshot };

function replaceDocInBundle(
    currentBundle: DocumentBundle,
    docId: DocId,
    incrementalKeys: readonly string[],
    mergedDoc: Doc<unknown>
): DocumentBundle {
    const nextBundle = new Map(currentBundle);
    for (const key of incrementalKeys) {
        nextBundle.delete(key);
    }
    nextBundle.set(docId, saveDoc(mergedDoc));
    return nextBundle;
}

function hasUnreadableRecordForDoc(snapshot: CrdtPersistenceSnapshot, docId: DocId): boolean {
    if (!snapshot.unreadableRecords) {
        return false;
    }
    for (const key of snapshot.unreadableRecords.keys()) {
        if (getPersistedBaseDocId(key) === docId) {
            return true;
        }
    }
    return false;
}

function conflictRetrySnapshot(
    conflict: Extract<Awaited<ReturnType<typeof saveAllToIdb>>, { status: 'conflict' }>
): CrdtPersistenceSnapshot {
    return storedProjectSnapshot.buildSnapshot(conflict);
}

function unreadableResultFields(snapshot: CrdtPersistenceSnapshot): {
    unreadableRecords?: ReadonlyMap<string, unknown>;
    unreadableDocuments?: readonly UnreadableStoredDocument[];
} {
    if (!snapshot.unreadableRecords || snapshot.unreadableRecords.size === 0) {
        return {};
    }
    const docs = snapshot.unreadableDocuments ? [...snapshot.unreadableDocuments] : [];
    return {
        unreadableRecords: new Map(snapshot.unreadableRecords),
        unreadableDocuments: docs,
    };
}

function resolveReadableDetachedTarget({
    snapshot,
    currentBundle,
    target,
    localBranchId,
    fallbackBranchName,
}: {
    snapshot: CrdtPersistenceSnapshot;
    currentBundle: DocumentBundle;
    target: DetachedRootTarget;
    localBranchId: string;
    fallbackBranchName?: string;
}): { activeTarget: DetachedRootTarget; durableTarget: ReturnType<typeof durableBranchDoc.load> } {
    let durableTarget: ReturnType<typeof durableBranchDoc.load> = null;
    let targetUnreadable = hasUnreadableRecordForDoc(snapshot, target.docId);
    if (!targetUnreadable) {
        try {
            durableTarget = durableBranchDoc.load(currentBundle, target.docId);
        } catch {
            targetUnreadable = true;
        }
    }
    if (!targetUnreadable) {
        return { activeTarget: target, durableTarget };
    }
    return {
        activeTarget: createRecoveryBranchTarget({
            localBranchId,
            fallbackBranchName,
            notifiedDurableLineage: snapshot.authority.rootLineage,
        }),
        durableTarget: null,
    };
}

async function saveReunitedRootStep({
    snapshot,
    currentBundle,
    localRoot,
    signal,
    shouldCommit,
}: {
    snapshot: CrdtPersistenceSnapshot;
    currentBundle: DocumentBundle;
    localRoot: Doc<unknown>;
    signal?: AbortSignal;
    shouldCommit: () => boolean;
}): Promise<StepOutcome> {
    const durableRoot = durableBranchDoc.load(currentBundle, DOC_PREFIX_ROOT);
    const { mergedDoc, mergedHeads, durableUnchanged, localChanged, durableBytes, incrementalKeys } =
        durableBranchDoc.merge(localRoot, durableRoot);
    const remoteBytesToMerge = localChanged ? durableBytes : undefined;
    if (durableUnchanged) {
        return {
            kind: 'done',
            result: {
                status: 'reunited',
                wrote: false,
                authority: snapshot.authority,
                bundle: currentBundle,
                ...unreadableResultFields(snapshot),
                mergedHeads,
                remoteBytesToMerge,
            },
        };
    }

    const nextBundle = replaceDocInBundle(currentBundle, DOC_PREFIX_ROOT, incrementalKeys, mergedDoc);
    const saved = await saveAllToIdb(nextBundle, {
        expectedAuthority: snapshot.authority,
        nextRootLineage: snapshot.authority.rootLineage,
        ...storedProjectSnapshot.preservedRecordsOption(snapshot.unreadableRecords),
        signal,
    });
    if (!shouldCommit()) {
        return { kind: 'done', result: { status: 'superseded' } };
    }
    if (saved.status === 'conflict') {
        return { kind: 'retry', snapshot: conflictRetrySnapshot(saved) };
    }
    return {
        kind: 'done',
        result: {
            status: 'reunited',
            wrote: true,
            authority: saved.authority,
            bundle: nextBundle,
            ...unreadableResultFields(snapshot),
            mergedHeads,
            remoteBytesToMerge,
        },
    };
}

async function registerDetachedBranchIfNeeded({
    target,
    shouldCommit,
    onTargetResolved,
}: {
    target: DetachedRootTarget;
    shouldCommit: () => boolean;
    onTargetResolved?: (target: DetachedRootTarget) => void;
}): Promise<DetachedRootTarget | null> {
    // Record the recovery target before attempting list registration so a
    // refused registration reuses the same branch instead of minting another.
    onTargetResolved?.(target);
    if (!target.needsListRegistration) {
        return target;
    }

    const registered = await branchStateAuthority.registerDetachedBranch({
        branchId: target.branchId,
        name: target.branchName,
        rootDocId: target.docId,
        sourceBranchId: null,
        createdAt: Date.now(),
        createdFromHeads: [],
        note: '',
    });
    if (!shouldCommit()) {
        return null;
    }
    if (registered.status === 'refused') {
        throw createBranchError(
            `Recovered branch edits were saved, but the branch list could not be updated (${registered.reason}).`
        );
    }
    const finalTarget: DetachedRootTarget = { ...target, needsListRegistration: false };
    onTargetResolved?.(finalTarget);
    return finalTarget;
}

async function saveDetachedTargetStep({
    snapshot,
    currentBundle,
    target,
    localRoot,
    localBranchId,
    fallbackBranchName,
    signal,
    shouldCommit,
    onTargetResolved,
}: {
    snapshot: CrdtPersistenceSnapshot;
    currentBundle: DocumentBundle;
    target: DetachedRootTarget;
    localRoot: Doc<unknown>;
    localBranchId: string;
    fallbackBranchName?: string;
    signal?: AbortSignal;
    shouldCommit: () => boolean;
    onTargetResolved?: (target: DetachedRootTarget) => void;
}): Promise<StepOutcome> {
    const { activeTarget, durableTarget } = resolveReadableDetachedTarget({
        snapshot,
        currentBundle,
        target,
        localBranchId,
        fallbackBranchName,
    });

    const { mergedDoc, mergedHeads, durableUnchanged, localChanged, durableBytes, incrementalKeys } =
        durableBranchDoc.merge(localRoot, durableTarget);
    const remoteBytesToMerge = localChanged ? durableBytes : undefined;

    let committedAuthority = snapshot.authority;
    let committedBundle = currentBundle;
    let wrote = false;

    if (!durableUnchanged) {
        const nextBundle = replaceDocInBundle(currentBundle, activeTarget.docId, incrementalKeys, mergedDoc);
        const saved = await saveAllToIdb(nextBundle, {
            expectedAuthority: snapshot.authority,
            nextRootLineage: snapshot.authority.rootLineage,
            ...storedProjectSnapshot.preservedRecordsOption(snapshot.unreadableRecords),
            signal,
        });
        if (!shouldCommit()) {
            return { kind: 'done', result: { status: 'superseded' } };
        }
        if (saved.status === 'conflict') {
            return { kind: 'retry', snapshot: conflictRetrySnapshot(saved) };
        }
        committedAuthority = saved.authority;
        committedBundle = nextBundle;
        wrote = true;
    }

    const finalTarget = await registerDetachedBranchIfNeeded({
        target: activeTarget,
        shouldCommit,
        onTargetResolved,
    });
    if (!finalTarget) {
        return { kind: 'done', result: { status: 'superseded' } };
    }
    return {
        kind: 'done',
        result: {
            status: 'saved',
            wrote,
            authority: committedAuthority,
            bundle: committedBundle,
            ...unreadableResultFields(snapshot),
            target: finalTarget,
            mergedHeads,
            remoteBytesToMerge,
        },
    };
}

function validateDetachedSnapshot({
    snapshot,
    localBranchId,
    expectedEpoch,
}: {
    snapshot: CrdtPersistenceSnapshot | null;
    localBranchId: string;
    expectedEpoch?: string;
}): { kind: 'valid'; snapshot: CrdtPersistenceSnapshot & { bundle: DocumentBundle } } | StepOutcome {
    if (!snapshot?.bundle) {
        return {
            kind: 'done',
            result: {
                status: 'unrecoverable-lineage-conflict',
                localRootLineage: localBranchId,
                durableRootLineage: snapshot?.authority.rootLineage ?? '',
            },
        };
    }
    if (expectedEpoch !== undefined && snapshot.authority.epoch !== expectedEpoch) {
        throw new Error('[CrdtPersistence] Project authority changed; reload is required before saving');
    }
    return { kind: 'valid', snapshot: { ...snapshot, bundle: snapshot.bundle } };
}

/**
 * Save a tab's live root document without touching the durable `root` slot
 * when another tab has moved the project to a different branch lineage.
 *
 * If durable storage has moved back to `localBranchId` (and we have not
 * already forked to a recovery branch), merges back into durable `root` and
 * returns `reunited`.
 */
export async function saveDetachedBranchRoot({
    localRoot,
    localBranchId,
    fallbackBranchName,
    expectedEpoch,
    existingTarget,
    initialSnapshot,
    signal,
    shouldCommit,
    onTargetResolved,
}: SaveDetachedBranchRootInput): Promise<SaveDetachedBranchRootResult> {
    let snapshot: CrdtPersistenceSnapshot | null = initialSnapshot ?? (await loadPersistenceSnapshotFromIdb());
    let activeTarget = existingTarget;

    while (shouldCommit()) {
        const validated = validateDetachedSnapshot({ snapshot, localBranchId, expectedEpoch });
        if (validated.kind === 'done') {
            return validated.result;
        }
        if (validated.kind === 'retry') {
            snapshot = validated.snapshot;
            continue;
        }

        const currentSnapshot = validated.snapshot;
        const currentBundle = currentSnapshot.bundle;
        if (!activeTarget?.wasCreated && currentSnapshot.authority.rootLineage === localBranchId) {
            const step = await saveReunitedRootStep({
                snapshot: currentSnapshot,
                currentBundle,
                localRoot,
                signal,
                shouldCommit,
            });
            if (step.kind === 'done') {
                return step.result;
            }
            snapshot = step.snapshot;
            continue;
        }

        const target = resolveDetachedTarget({
            localBranchId,
            fallbackBranchName,
            existingTarget: activeTarget,
            durableBundle: currentBundle,
        });
        if (!target) {
            return {
                status: 'unrecoverable-lineage-conflict',
                localRootLineage: localBranchId,
                durableRootLineage: currentSnapshot.authority.rootLineage,
            };
        }
        activeTarget = target;

        const step = await saveDetachedTargetStep({
            snapshot: currentSnapshot,
            currentBundle,
            target,
            localRoot,
            localBranchId,
            fallbackBranchName,
            signal,
            shouldCommit,
            onTargetResolved,
        });
        if (step.kind === 'done') {
            return step.result;
        }
        snapshot = step.snapshot;
    }

    return { status: 'superseded' };
}
