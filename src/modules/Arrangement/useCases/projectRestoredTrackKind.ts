import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

export function projectRestoredTrackKind(
    action: Extract<AppAction, { type: 'restoreTrackClipStates' }>,
    projected: Track
): void {
    // Restoring a clip collection can return a flattened track to its captured kind;
    // a later batch member's planned route must see that final kind.
    for (const restored of action.payload.replacement) {
        if (restored.trackId === projected.id) {
            projected.kind = restored.trackFields.kind;
        }
    }
}
