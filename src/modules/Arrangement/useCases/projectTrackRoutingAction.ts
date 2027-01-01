import { resolveLevelFields, SEND_LEVEL_LAW } from '#/utils/audioLevelLaw';
import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export type TrackRoutingAction = ActionOf<
    'setTrackOutput' | 'addSend' | 'removeSend' | 'setSend' | 'setMidiOutput' | 'clearMidiOutput' | 'restoreMidiOutput'
>;

function projectAddedSend(action: ActionOf<'addSend'>, projected: Track): void {
    // The send does not exist yet, so a relative request measures from
    // unity — the same reference `handleAddSend` writes against.
    const resolved = resolveLevelFields(
        {
            linear: action.payload.level,
            absoluteDb: action.payload.levelDb,
            deltaDb: action.payload.deltaDb,
        },
        SEND_LEVEL_LAW.unity,
        SEND_LEVEL_LAW
    );
    if (resolved.ok) {
        projected.sends.push({
            busId: action.payload.busId,
            level: resolved.linear,
            preFader: action.payload.preFader ?? false,
        });
    }
}

function projectSendLevel(action: ActionOf<'setSend'>, projected: Track): void {
    // A batch that adjusts the same send twice has to compound the same
    // way a repeated `setTrackGain` does: the second action's `deltaDb` is
    // relative to what the first one left the send at.
    const send = projected.sends.find((candidate) => candidate.busId === action.payload.busId);
    if (!send) {
        return;
    }
    const resolved = resolveLevelFields(
        {
            linear: action.payload.level,
            absoluteDb: action.payload.levelDb,
            deltaDb: action.payload.deltaDb,
        },
        send.level,
        SEND_LEVEL_LAW
    );
    if (resolved.ok) {
        send.level = resolved.linear;
        if (action.payload.preFader !== undefined) {
            send.preFader = action.payload.preFader;
        }
    }
}

/** Projects a track's audio or MIDI routing mutation onto the cloned `Track` record. */
export function projectTrackRoutingAction(action: TrackRoutingAction, projected: Track): void {
    switch (action.type) {
        case 'setTrackOutput':
            projected.outputId = action.payload.outputId;
            break;
        case 'addSend':
            projectAddedSend(action, projected);
            break;
        case 'removeSend':
            projected.sends = projected.sends.filter((send) => send.busId !== action.payload.busId);
            break;
        case 'setSend':
            projectSendLevel(action, projected);
            break;
        case 'setMidiOutput':
            projected.midiOutputTrackId = action.payload.destinationTrackId;
            break;
        case 'clearMidiOutput':
            projected.midiOutputTrackId = null;
            break;
        case 'restoreMidiOutput':
            projected.midiOutputTrackId = action.payload.replacement;
            break;
    }
}
