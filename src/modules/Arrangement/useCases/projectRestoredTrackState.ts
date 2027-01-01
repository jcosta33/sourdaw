import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackClipStatesAction = Extract<AppAction, { type: 'restoreTrackClipStates' }>;

function projectRestoredTrackKind(action: RestoreTrackClipStatesAction, projected: Track): void {
    // Restoring a clip collection can return a flattened track to its captured kind;
    // a later batch member's planned route must see that final kind.
    for (const restored of action.payload.replacement) {
        if (restored.trackId === projected.id) {
            projected.kind = restored.trackFields.kind;
        }
    }
}

function projectRestoredRouting(action: RestoreTrackClipStatesAction, projected: Track): void {
    const patch = action.payload.routingPatches?.find((candidate) => candidate.trackId === projected.id);
    if (!patch) {
        return;
    }
    projected.outputId = patch.replacement.outputId;
    projected.sends = patch.replacement.sends.map((send) => ({
        busId: send.busId,
        level: send.level,
        preFader: send.preFader,
    }));
    if (Object.hasOwn(patch.replacement, 'midiOutputTrackId')) {
        projected.midiOutputTrackId = patch.replacement.midiOutputTrackId ?? null;
    }
}

export function projectRestoredTrackState(action: RestoreTrackClipStatesAction, projected: Track): void {
    projectRestoredTrackKind(action, projected);
    projectRestoredRouting(action, projected);
}
