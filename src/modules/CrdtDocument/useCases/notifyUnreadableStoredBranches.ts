import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type UnreadableStoredDocument } from '../models/UnreadableStoredDocument';
import { branchStore } from '../stores/branchStore';

import { getBranchBackingDocId } from './crdtBranching/getBranchBackingDocId';

function formatUnreadableDocLabel(docId: string): string {
    const branch = branchStore.value?.branches.find(
        (candidate) => candidate.rootDocId === docId || getBranchBackingDocId(candidate) === docId
    );
    if (branch) {
        return `"${branch.name}"`;
    }
    const stripped = docId.replace(/^branch_/, '');
    return `"${stripped || docId}"`;
}

export function notifyUnreadableStoredBranches(unreadableDocuments: readonly UnreadableStoredDocument[]): void {
    if (unreadableDocuments.length === 0) {
        return;
    }

    const labels = unreadableDocuments.map((entry) => formatUnreadableDocLabel(entry.docId));
    const [firstLabel] = labels;
    const subject =
        labels.length === 1 && firstLabel !== undefined
            ? `Branch ${firstLabel} could not be read from storage`
            : `Branches ${labels.join(', ')} could not be read from storage`;
    const message = `${subject}. The project opened with the remaining readable branches, and the damaged data was left untouched in storage.`;

    logger.warn('[CrdtDocument] Unreadable stored branch documents preserved:', {
        documents: unreadableDocuments,
    });
    notifyUser(message, 'warning');
}
