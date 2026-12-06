import { branchStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    DOC_PREFIX_ROOT,
    durableDocumentMatchesLiveIgnoringSaveWrites,
    hasCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { projectStore } from '#/modules/Project/stores';
import { getDurableProjectOwnerId } from '#/modules/Project/useCases';

import {
    type CreativeThreadMirror,
    type CreativeThreadOutcome,
    type CreativeThreadScope,
} from '../stores/creativeThreadSessionMirror';

/** The caller settles pending project writes before taking this document witness. */
export function readCreativeThreadSessionForProject(
    saved: CreativeThreadMirror | null
): { scope: CreativeThreadScope; outcomes: CreativeThreadOutcome[] } | null {
    const projectId = getDurableProjectOwnerId();
    const branchId = branchStore.value?.activeBranchId;
    if (
        projectId === undefined ||
        branchId === undefined ||
        projectStore.value?.loading ||
        !hasCrdtDoc(DOC_PREFIX_ROOT)
    ) {
        return null;
    }
    const witness = captureDurableDocumentWitness();
    const scope: CreativeThreadScope = { projectId, branchId, witness };
    if (
        saved === null ||
        saved.scope.projectId !== projectId ||
        saved.scope.branchId !== branchId ||
        (saved.scope.witness !== witness && !durableDocumentMatchesLiveIgnoringSaveWrites(saved.scope.witness))
    ) {
        return { scope, outcomes: [] };
    }
    return { scope, outcomes: saved.outcomes };
}
