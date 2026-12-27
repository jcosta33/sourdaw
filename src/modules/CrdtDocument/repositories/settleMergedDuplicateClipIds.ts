import { change, type Doc } from '@automerge/automerge';

import { applyDuplicateHeldClipResolutionsToDraft } from '../models/ApplyDuplicateHeldClipResolutionsToDraft';
import { findDocumentDuplicateHeldClipResolutions } from '../models/FindDocumentDuplicateHeldClipResolutions';

export function settleMergedDuplicateClipIds<TDoc>(document: Doc<TDoc>): Doc<TDoc> {
    const resolutions = findDocumentDuplicateHeldClipResolutions(document);
    if (!resolutions) {
        return document;
    }
    return change(document, (draft) => {
        applyDuplicateHeldClipResolutionsToDraft(draft, resolutions);
    });
}
