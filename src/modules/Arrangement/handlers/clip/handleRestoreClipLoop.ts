import { createHandler } from '#/utils/createHandler';

import { setClipLoop } from '../../useCases/clipLoop/setClipLoop';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isRestoreClipLoopPayload } from './isClipLoopSessionEntry';

type ClipLoopState = { present: boolean; enabled: boolean };

function readClipLoopState(clip: { loopEnabled?: boolean }): ClipLoopState {
    return { present: clip.loopEnabled !== undefined, enabled: clip.loopEnabled ?? false };
}

function statesMatch(left: ClipLoopState, right: ClipLoopState): boolean {
    return left.present === right.present && left.enabled === right.enabled;
}

export const handleRestoreClipLoop = createHandler<'restoreClipLoop'>({
    execute: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        if (!clip || !statesMatch(readClipLoopState(clip), action.payload.expected)) {
            return { status: 'conflict' };
        }

        const replacement = action.payload.replacement;
        const enabled = replacement.present ? replacement.enabled : undefined;
        // The anchor state rides only in entries recorded after the field
        // could carry it: absent decodes a legacy entry, which replays exactly
        // the call — and the enable restamp — it always did; `null` records a
        // captured clip that carried no anchor and removes any key the forward
        // action minted; a value puts the captured anchor back (#5198).
        // The loop length is written only while the clip still holds the one the
        // recorded edit left, so a later length survives the replay. An entry
        // without it changed none, so it leaves the length alone (#8996).
        let loopLengthWrite: number | null | 'unchanged' = 'unchanged';
        const holdsRecordedLength = Object.is(clip.loopLength ?? null, action.payload.expected.loopLength);
        if (replacement.loopLength !== undefined && holdsRecordedLength) {
            loopLengthWrite = replacement.loopLength;
        }
        return toHandlerExecutionResult(
            setClipLoop(action.payload.clipId, enabled, replacement.loopOriginBeat, loopLengthWrite)
        );
    },
    describe: () => ({ label: 'Restore clip loop state', inverseAction: null }),
    isNoop: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        if (!clip || !statesMatch(readClipLoopState(clip), action.payload.replacement)) {
            return false;
        }
        const replacementLength = action.payload.replacement.loopLength;
        return replacementLength === undefined || Object.is(clip.loopLength ?? null, replacementLength);
    },
    validateSessionActionArguments: isRestoreClipLoopPayload,
    undoable: false,
});
