import { change, load, save, type Doc } from '@automerge/automerge';

import { sanitize_action_history_state } from '../models/ActionHistoryState';
import { applyDuplicateHeldClipResolutionsToDraft } from '../models/ApplyDuplicateHeldClipResolutionsToDraft';
import { findDocumentDuplicateHeldClipResolutions } from '../models/FindDocumentDuplicateHeldClipResolutions';

type IncomingDocument = Record<string, unknown> & {
    actionHistory?: unknown;
};

export function sanitizeIncomingCrdtDocument(document: Doc<unknown>): Doc<unknown> {
    const raw_document: unknown = document;
    if (raw_document === null || typeof raw_document !== 'object') {
        return document;
    }

    const action_history: unknown = Reflect.get(document, 'actionHistory');
    const sanitized_history =
        action_history === undefined ? action_history : sanitize_action_history_state(action_history);
    const has_history_change = action_history !== undefined && sanitized_history !== action_history;
    const duplicate_resolutions = findDocumentDuplicateHeldClipResolutions(document);

    if (!has_history_change && duplicate_resolutions === null) {
        return document;
    }

    let sanitized_document = load<IncomingDocument>(save(document));
    sanitized_document = change(sanitized_document, (draft) => {
        if (has_history_change) {
            draft.actionHistory = sanitized_history;
        }
        if (duplicate_resolutions) {
            applyDuplicateHeldClipResolutionsToDraft(draft, duplicate_resolutions);
        }
    });
    return sanitized_document;
}
