import { restoreMidiClipData } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip } from '../../models/Track';
import { restoreTakesForClip } from '../../useCases/comping/restoreTakesForClip';
import { updateTrack } from '../../useCases/updateTrack';
import { pairedInverseForRedo } from '../clip/takeRetirementRedo';

import { recordingRestoreTargetIsClear } from './recordingReplayOwnership';
import { isRecordingRestoreSessionPayload } from './recordingSessionEntry';

type RestoreRecordingAction = Extract<AppAction, { type: 'restoreRecording' }>;

/**
 * The take capture the paired inverse recorded when it ran at undo time.
 *
 * Read from the inverse on the live future stack rather than this action's own
 * payload: the session mirror serializes the entry at commit time and parses the
 * inverse and the redo into independent objects, so a capture the undo filled
 * in place is not shared with the redo once the entry crossed a reload. A redo
 * with no paired entry — a legacy entry or a direct call — has only its own
 * payload's commit-time capture to fall back on; a paired legacy inverse with
 * no capture falls back to that payload as well.
 */
function pendingRetiredTakeLanes(action: RestoreRecordingAction): readonly RetiredTakeLaneSnapshot[] {
    const inverse = pairedInverseForRedo(action);
    if (inverse?.type === 'discardRecording') {
        return inverse.payload.retiredTakeLanes ?? action.payload.retiredTakeLanes;
    }
    return action.payload.retiredTakeLanes;
}

/**
 * Explicit redo of `commitRecording`. Replays the clip, the take-lane state the
 * removal retired, and the clip's MIDI data, so the same clip id, placement,
 * take membership, and notes come back without a second capture. The clip is
 * re-appended only when it is absent — never duplicated — and
 * `restoreTakesForClip` reconciles the retired takes into whatever lane the
 * track holds now, so a later edit to that lane survives. The capture comes
 * from the paired inverse's undo-time capture when one exists, so takes and
 * comp edits that landed after the commit survive the round trip.
 */
export const handleRestoreRecording = createHandler<'restoreRecording'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => isRecordingRestoreSessionPayload(action.payload),
    validateSessionActionArguments: isRecordingRestoreSessionPayload,
    validate: recordingRestoreTargetIsClear,
    execute: (action, context) => {
        if (!recordingRestoreTargetIsClear(action, context)) {
            return { status: 'conflict' };
        }
        const { clip, midiNotesSnapshot, midiCcSnapshot, midiPitchBendSnapshot } = action.payload;
        const { kneadState, ...snapshot } = structuredClone(clip);
        const recorded: Clip = snapshot;
        if (kneadState) {
            recorded.kneadState = {
                ...kneadState,
                blobs: kneadState.blobs.map((blob) => ({ ...blob, pitchCurveCents: [...blob.pitchCurveCents] })),
            };
        }
        updateTrack(clip.trackId, (time) => ({ ...time, clips: [...time.clips, recorded] }));
        restoreTakesForClip(pendingRetiredTakeLanes(action));
        restoreMidiClipData({
            clipId: clip.id,
            notesSnapshot: midiNotesSnapshot,
            controlChangeSnapshot: midiCcSnapshot,
            pitchBendSnapshot: midiPitchBendSnapshot,
        });
        return undefined;
    },
    describe: () => ({ label: 'Restore recording' }),
    undoable: false,
});
