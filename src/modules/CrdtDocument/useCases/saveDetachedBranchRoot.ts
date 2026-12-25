import {
    clone as cloneDoc,
    getHeads,
    load as loadDoc,
    loadIncremental,
    merge as mergeDocs,
    save as saveDoc,
    type Doc,
} from '@automerge/automerge';

import { createBranchError } from '../errors/BranchError';
import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import {
    loadPersistenceSnapshotFromIdb,
    type CrdtPersistenceSnapshot,
} from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { saveAllToIdb } from '../repositories/crdtPersistence/saveAllToIdb';
import { branchStore } from '../stores/branchStore';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';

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
          mergedHeads: string[];
          remoteBytesToMerge?: Uint8Array;
      }
    | {
          status: 'saved';
          wrote: boolean;
          authority: CrdtPersistenceAuthority;
          bundle: DocumentBundle;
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

export function haveSameHeads(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedLeft = left.map(String).toSorted();
    const sortedRight = right.map(String).toSorted();
    return sortedLeft.every((head, index) => head === sortedRight[index]);
}

const INCREMENTAL_KEY_MARKER = ':incremental:';

function loadDurableDocWithIncrementals(
    bundle: DocumentBundle,
    docId: DocId
): { doc: Doc<unknown>; bytes: Uint8Array; incrementalKeys: string[] } | null {
    const baseBytes = bundle.get(docId);
    if (!baseBytes) {
        return null;
    }
    const prefix = `${docId}${INCREMENTAL_KEY_MARKER}`;
    const incrementalKeys = [...bundle.keys()].filter((key) => key.startsWith(prefix)).toSorted(compareIncrementalKeys);
    if (incrementalKeys.length === 0) {
        return { doc: loadDoc(baseBytes), bytes: baseBytes, incrementalKeys: [] };
    }
    let doc = loadDoc(baseBytes);
    for (const key of incrementalKeys) {
        const chunk = bundle.get(key);
        if (chunk) {
            doc = loadIncremental(doc, chunk);
        }
    }
    const compactedBytes = saveDoc(doc);
    return { doc: loadDoc(compactedBytes), bytes: compactedBytes, incrementalKeys };
}

function mergeWithDurableDoc(
    localRoot: Doc<unknown>,
    durable: { doc: Doc<unknown>; bytes: Uint8Array; incrementalKeys: string[] } | null
): {
    mergedDoc: Doc<unknown>;
    mergedHeads: string[];
    durableUnchanged: boolean;
    localChanged: boolean;
    durableBytes: Uint8Array | undefined;
    incrementalKeys: string[];
} {
    const localHeads = getHeads(localRoot).map(String);
    if (!durable) {
        return {
            mergedDoc: cloneDoc(localRoot),
            mergedHeads: localHeads,
            durableUnchanged: false,
            localChanged: false,
            durableBytes: undefined,
            incrementalKeys: [],
        };
    }

    const durableHeads = getHeads(durable.doc).map(String);
    const mergedDoc = mergeDocs(cloneDoc(durable.doc), cloneDoc(localRoot));
    const mergedHeads = getHeads(mergedDoc).map(String);
    return {
        mergedDoc,
        mergedHeads,
        durableUnchanged: haveSameHeads(durableHeads, mergedHeads),
        localChanged: !haveSameHeads(localHeads, mergedHeads),
        durableBytes: durable.bytes,
        incrementalKeys: durable.incrementalKeys,
    };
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
        if (existingTarget?.wasCreated) {
            const registered = storedState.branches.find((branch) => branch.branchId === existingTarget.branchId);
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

        const existing = storedState.branches.find((branch) => branch.branchId === localBranchId);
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
        if (!snapshot?.bundle) {
            return {
                status: 'unrecoverable-lineage-conflict',
                localRootLineage: localBranchId,
                durableRootLineage: snapshot?.authority.rootLineage ?? '',
            };
        }
        if (expectedEpoch !== undefined && snapshot.authority.epoch !== expectedEpoch) {
            throw new Error('[CrdtPersistence] Project authority changed; reload is required before saving');
        }

        const currentBundle = snapshot.bundle;
        if (!activeTarget?.wasCreated && snapshot.authority.rootLineage === localBranchId) {
            const durableRoot = loadDurableDocWithIncrementals(currentBundle, DOC_PREFIX_ROOT);
            const { mergedDoc, mergedHeads, durableUnchanged, localChanged, durableBytes, incrementalKeys } =
                mergeWithDurableDoc(localRoot, durableRoot);
            if (durableUnchanged) {
                return {
                    status: 'reunited',
                    wrote: false,
                    authority: snapshot.authority,
                    bundle: currentBundle,
                    mergedHeads,
                    remoteBytesToMerge: localChanged ? durableBytes : undefined,
                };
            }

            const nextBundle = new Map(currentBundle);
            for (const key of incrementalKeys) {
                nextBundle.delete(key);
            }
            nextBundle.set(DOC_PREFIX_ROOT, saveDoc(mergedDoc));
            const saved = await saveAllToIdb(nextBundle, {
                expectedAuthority: snapshot.authority,
                nextRootLineage: snapshot.authority.rootLineage,
                signal,
            });
            if (!shouldCommit()) {
                return { status: 'superseded' };
            }
            if (saved.status === 'conflict') {
                snapshot = { authority: saved.authority, bundle: saved.bundle };
                continue;
            }
            return {
                status: 'reunited',
                wrote: true,
                authority: saved.authority,
                bundle: nextBundle,
                mergedHeads,
                remoteBytesToMerge: localChanged ? durableBytes : undefined,
            };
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
                durableRootLineage: snapshot.authority.rootLineage,
            };
        }
        activeTarget = target;

        const durableTarget = loadDurableDocWithIncrementals(currentBundle, target.docId);
        const { mergedDoc, mergedHeads, durableUnchanged, localChanged, durableBytes, incrementalKeys } =
            mergeWithDurableDoc(localRoot, durableTarget);
        if (durableUnchanged && !target.needsListRegistration) {
            onTargetResolved?.(target);
            return {
                status: 'saved',
                wrote: false,
                authority: snapshot.authority,
                bundle: currentBundle,
                target,
                mergedHeads,
                remoteBytesToMerge: localChanged ? durableBytes : undefined,
            };
        }

        let committedAuthority = snapshot.authority;
        let committedBundle = currentBundle;
        let wrote = false;
        if (!durableUnchanged) {
            const nextBundle = new Map(currentBundle);
            for (const key of incrementalKeys) {
                nextBundle.delete(key);
            }
            nextBundle.set(target.docId, saveDoc(mergedDoc));
            const saved = await saveAllToIdb(nextBundle, {
                expectedAuthority: snapshot.authority,
                nextRootLineage: snapshot.authority.rootLineage,
                signal,
            });
            if (!shouldCommit()) {
                return { status: 'superseded' };
            }
            if (saved.status === 'conflict') {
                snapshot = { authority: saved.authority, bundle: saved.bundle };
                continue;
            }
            committedAuthority = saved.authority;
            committedBundle = nextBundle;
            wrote = true;
        }

        // Record the recovery target before attempting list registration so a
        // refused registration reuses the same branch instead of minting another.
        onTargetResolved?.(target);

        let finalTarget = target;
        if (target.needsListRegistration) {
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
                return { status: 'superseded' };
            }
            if (registered.status === 'refused') {
                throw createBranchError(
                    `Recovered branch edits were saved, but the branch list could not be updated (${registered.reason}).`
                );
            }
            finalTarget = { ...target, needsListRegistration: false };
            onTargetResolved?.(finalTarget);
        }

        return {
            status: 'saved',
            wrote,
            authority: committedAuthority,
            bundle: committedBundle,
            target: finalTarget,
            mergedHeads,
            remoteBytesToMerge: localChanged ? durableBytes : undefined,
        };
    }

    return { status: 'superseded' };
}
