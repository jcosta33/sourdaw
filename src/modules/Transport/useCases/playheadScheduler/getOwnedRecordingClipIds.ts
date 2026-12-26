import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { takeOwnsRecordingRoot } from '#/modules/Arrangement/useCases';

const EMPTY_CLIP_IDS: readonly string[] = [];

/** Active recording clip IDs when the take owns the live project root, otherwise empty. */
export function getOwnedRecordingClipIds(): readonly string[] {
    if (activeRecordingRef.current.length === 0 || !takeOwnsRecordingRoot()) {
        return EMPTY_CLIP_IDS;
    }
    return activeRecordingRef.current;
}
