import { createHandler } from '#/utils/createHandler';

import { setClipLoop } from '../../useCases/clipLoop/setClipLoop';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isRestoreClipLoopPayload } from './isClipLoopSessionEntry';

type ClipLoopState = { present: boolean; enabled: boolean };

function readClipLoopState(clip: { loopEnabled?: boolean }): ClipLoopState {
    return { present: clip.loopEnabled !== undefined, enabled: clip.loopEnabled ?? false };
}

function statesMatch(left: ClipLoopState, right: ClipLoopState): boolean {
    return left.present === right.present && left.enabled === right.enabled;
}

function anchorMatchesExpected(
    clip: { loopOriginBeat?: number },
    expected: { loopOriginBeat?: number | null }
): boolean {
    return expected.loopOriginBeat === undefined || (clip.loopOriginBeat ?? null) === expected.loopOriginBeat;
}

export const handleRestoreClipLoop = createHandler<'restoreClipLoop'>({
    canReportConflict: true,
    execute: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        if (
            !clip ||
            !statesMatch(readClipLoopState(clip), action.payload.expected) ||
            !anchorMatchesExpected(clip, action.payload.expected)
        ) {
            return { status: 'conflict' };
        }

        const replacement = action.payload.replacement;
        const enabled = replacement.present ? replacement.enabled : undefined;
        // The anchor state rides only in entries recorded after the field
        // could carry it: absent decodes a legacy entry, which replays exactly
        // the call — and the enable restamp — it always did; `null` records a
        // captured clip that carried no anchor and removes any key the forward
        // action minted; a value puts the captured anchor back (#5198).
        return toGuardedHandlerExecutionResult(
            setClipLoop(action.payload.clipId, enabled, replacement.loopOriginBeat),
            {
                guarded: true,
            }
        );
    },
    describe: () => ({ label: 'Restore clip loop state', inverseAction: null }),
    isNoop: (action) => {
        const clip = getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((candidate) => candidate.id === action.payload.clipId);
        if (
            !clip ||
            !statesMatch(readClipLoopState(clip), action.payload.expected) ||
            !anchorMatchesExpected(clip, action.payload.expected)
        ) {
            return false;
        }
        if (
            action.payload.replacement.loopOriginBeat !== undefined &&
            (clip.loopOriginBeat ?? null) !== action.payload.replacement.loopOriginBeat
        ) {
            return false;
        }
        return statesMatch(readClipLoopState(clip), action.payload.replacement);
    },
    validateSessionActionArguments: isRestoreClipLoopPayload,
    undoable: false,
});
