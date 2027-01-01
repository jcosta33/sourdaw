import { getHeads, merge, clone as cloneDoc } from '@automerge/automerge';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { valuesEqual } from '#/utils/structuralEquality';

import { createBranchError } from '../../errors/BranchError';
import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { settleMergedDuplicateClipIds } from '../../repositories/settleMergedDuplicateClipIds';
import { branchStore } from '../../stores/branchStore';
import { isUnreadableStoredDocument } from '../isUnreadableStoredDocument';

import { runBranchLineageTransition } from './runBranchLineageTransition';

export type MergeBranchOutcome = {
    tracksAdded: number;
    documentsMerged: number;
    documentsNew: number;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectDocumentTrackIds(document: unknown): Set<string> {
    const ids = new Set<string>();
    if (!isObjectRecord(document)) {
        return ids;
    }
    const tracksSlot: unknown = Reflect.get(document, 'tracks');
    if (!isObjectRecord(tracksSlot)) {
        return ids;
    }
    const tracks: unknown = Reflect.get(tracksSlot, 'tracks');
    if (!Array.isArray(tracks)) {
        return ids;
    }
    for (const track of tracks) {
        if (!isObjectRecord(track)) {
            continue;
        }
        const id: unknown = Reflect.get(track, 'id');
        if (typeof id === 'string' && id.length > 0) {
            ids.add(id);
        }
    }
    return ids;
}

function countAddedTrackIds(before: ReadonlySet<string>, after: ReadonlySet<string>): number {
    let added = 0;
    for (const id of after) {
        if (!before.has(id)) {
            added += 1;
        }
    }
    return added;
}

/**
 * Merge a source branch into the current (target) branch.
 *
 * The target is always the *active* branch. `DOC_PREFIX_ROOT` mirrors the active
 * branch's working document, but we resolve the active branch explicitly and
 * validate the source is a different branch before merging — otherwise, combined
 * with a mis-routed root slot, a merge could silently land in the wrong branch.
 */
export async function mergeBranch(sourceBranchId: string): Promise<MergeBranchOutcome | undefined> {
    const state = branchStore.value;
    if (!state) {
        return undefined;
    }

    const sourceBranch = state.branches.find((b) => b.branchId === sourceBranchId);
    if (!sourceBranch) {
        throw createBranchError(`Source branch not found: ${sourceBranchId}`);
    }

    const activeBranch = state.branches.find((b) => b.branchId === state.activeBranchId);
    if (!activeBranch) {
        throw createBranchError(`Active branch not found: ${state.activeBranchId}`);
    }

    if (sourceBranchId === state.activeBranchId) {
        throw createBranchError('Cannot merge a branch into itself');
    }
    if (isUnreadableStoredDocument(sourceBranch.rootDocId)) {
        throw createBranchError(`Branch "${sourceBranch.name}" could not be read from storage and cannot be merged.`);
    }

    flushAutomergeStorageWrites();
    const sourceDoc = automergeRepository.getDoc(sourceBranch.rootDocId);
    // The active branch's live document is the root slot, which mirrors it.
    const targetDoc = automergeRepository.getDoc(DOC_PREFIX_ROOT);

    if (!sourceDoc || !targetDoc) {
        throw createBranchError('Cannot merge: missing documents');
    }

    return await runBranchLineageTransition({
        affectedDocIds: [DOC_PREFIX_ROOT, activeBranch.rootDocId],
        from: state.activeBranchId,
        previousState: state,
        to: state.activeBranchId,
        apply: () => {
            const beforeHeads = getHeads(targetDoc).map(String);
            const beforeTrackIds = collectDocumentTrackIds(targetDoc);
            const merged = settleMergedDuplicateClipIds(merge(targetDoc, sourceDoc));
            const afterHeads = getHeads(merged).map(String);
            const afterTrackIds = collectDocumentTrackIds(merged);
            automergeRepository.replaceRootContentPreservingIdentity(merged);
            if (activeBranch.rootDocId !== DOC_PREFIX_ROOT) {
                automergeRepository.replaceDoc(activeBranch.rootDocId, cloneDoc(merged));
            }
            const documentsMerged = valuesEqual(beforeHeads, afterHeads) ? 0 : 1;
            return {
                result: {
                    tracksAdded: countAddedTrackIds(beforeTrackIds, afterTrackIds),
                    documentsMerged,
                    documentsNew: 0,
                },
            };
        },
    });
}
