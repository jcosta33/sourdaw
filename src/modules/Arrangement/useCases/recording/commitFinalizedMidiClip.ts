import { logger } from '#/infra/logger/appLogger';
import { isAppActionConflictError } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { captureRecordedControllerRetirement } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip } from '../../stores/trackStore';

import { commitRecording } from './commitRecording';
import { discardRecording } from './discardRecording';
import {
    RecordingCommitOwnershipRefusal,
    RecordingRootMovedRefusal,
    recordingCommitGroups,
} from './recordingCommitGroup';

export type StopRecordingOutcome = 'refused' | 'closed';

function noop(): void {}

/**
 * Commit one finalized MIDI clip on the root that opened its capture, retiring
 * its buffered controllers cleanly when the owning track was deleted before commit.
 */
export function commitFinalizedMidiClip(
    clip: Clip,
    stillOwnsCaptureRoot: () => boolean
): Promise<StopRecordingOutcome> {
    let retireControllers = noop;
    if (!recordingCommitGroups.has(clip.id)) {
        retireControllers = captureRecordedControllerRetirement(clip.id);
    }
    // The queued commit must re-check the root; a refused resume is distinct
    // from a commit that landed just before the root moved.
    return commitRecording(clip, undefined, {
        shouldExecute: () => {
            if (!stillOwnsCaptureRoot()) {
                throw new RecordingRootMovedRefusal();
            }
            return true;
        },
    })
        .then(() => {
            const raw = getCrdtDoc<{ tracks: { tracks: { clips: { id: string }[] }[] } }>('root');
            if (
                stillOwnsCaptureRoot() &&
                !raw?.tracks.tracks.some((track) => track.clips.some((row) => row.id === clip.id))
            ) {
                retireControllers();
                return 'refused' as const;
            }
            return 'closed' as const;
        })
        .catch((error: unknown) => {
            if (isAppActionConflictError(error) && stillOwnsCaptureRoot()) {
                const raw = getCrdtDoc<{ tracks: { tracks: { id: string }[] } }>('root');
                if (!raw?.tracks.tracks.some((track) => track.id === clip.trackId)) {
                    retireControllers();
                    return 'refused' as const;
                }
            }
            if (error instanceof RecordingCommitOwnershipRefusal) {
                notifyUser('Recording changed while it was finishing; your current edit was kept.', 'warning');
                return 'refused' as const;
            }
            if (error instanceof RecordingRootMovedRefusal) {
                notifyUser(
                    'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
                    'warning'
                );
                return 'refused' as const;
            }
            logger.error(new Error('MIDI recording commit failed', { cause: error }));
            // A failed commit retires its provisional result only on the root
            // that owns the take, never on a successor branch.
            if (stillOwnsCaptureRoot()) {
                notifyUser('Recording failed — the take was discarded. Try recording again.', 'error');
                discardRecording(clip.id);
                retireControllers();
            } else {
                notifyUser(
                    'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
                    'warning'
                );
            }
            return 'closed' as const;
        });
}
