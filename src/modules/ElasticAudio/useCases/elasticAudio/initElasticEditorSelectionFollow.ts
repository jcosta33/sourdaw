import { clipSelectionStore } from '#/modules/Arrangement/stores';

import { elasticAudioStore } from '../../stores/elasticAudio';

import { openElasticEditor } from './openElasticEditor';

function selectedClipId(): string | null {
    return clipSelectionStore.value?.selectedClipId ?? null;
}

/** Moves an open Elastic editor to the primary selected clip whenever that selection changes. */
export function initElasticEditorSelectionFollow(): () => void {
    let previousClipId = selectedClipId();
    return clipSelectionStore.subscribe(() => {
        // Read the store, not the notified value: an earlier subscriber may have rewritten the
        // selection during this same notification, leaving the notified value out of date.
        const clipId = selectedClipId();
        if (clipId === previousClipId) {
            return;
        }
        previousClipId = clipId;
        const openClipId = elasticAudioStore.value?.openClipId ?? null;
        if (clipId === null || openClipId === null || clipId === openClipId) {
            return;
        }
        openElasticEditor(clipId);
    });
}
