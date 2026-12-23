import { type AppAction } from '#/utils/handlerContract';

import { type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';
import { recordedControllerTakeState } from '../../repositories/webMidi/recordedControllerTakeState';

import { detachPendingOverdubPass } from './detachPendingOverdubPass';
import { planOverdubPass } from './planOverdubPass';
import { reportOverdubPassFailure } from './reportOverdubPassFailure';

/**
 * Synchronously detach pending overdub buffers (for clips the recorder did not
 * open) so a caller committing newly opened MIDI clips can land them in the
 * same undoable batch without a later `isRecording: false` falling edge seeing
 * or double-landing them.
 *
 * `excludeClipIds` names the newly opened clips the caller is committing, so
 * their buffers stay for `commitRecording` even when `beginRecordedControllerTake`
 * did not mark them in `openedClipIds`.
 *
 * Returns `null` when no non-opened buffers exist. Otherwise returns a handle
 * that serializes planning and execution onto `recordedControllerTakeState.overdubLanding`
 * without registering a duplicate `pendingOverdubLandings` entry — the caller's
 * own recording-commit promise is already tracked by Transport.
 */
export function takePendingOverdubPass(excludeClipIds: readonly string[] = []) {
    const pass = detachPendingOverdubPass(new Set(excludeClipIds));
    if (pass.length === 0) {
        return null;
    }
    let plannedClips: OverdubControllerRowsSnapshot[] | null = null;

    function runInOrder<TResult>(
        commit: (action: Extract<AppAction, { type: 'appendOverdubControllers' }> | null) => Promise<TResult>,
        shouldPlan?: () => boolean
    ): Promise<TResult> {
        const result = recordedControllerTakeState.overdubLanding.then(() => {
            if (shouldPlan?.() === false) {
                return commit(null);
            }
            let clips: OverdubControllerRowsSnapshot[];
            try {
                clips = planOverdubPass(pass);
            } catch (error: unknown) {
                reportOverdubPassFailure(pass, null, error);
                return commit(null);
            }
            if (clips.length === 0) {
                return commit(null);
            }
            plannedClips = clips;
            return commit({ type: 'appendOverdubControllers', payload: { clips } });
        });
        recordedControllerTakeState.overdubLanding = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    function reportFailure(error: unknown): void {
        reportOverdubPassFailure(pass, plannedClips, error);
    }

    return { runInOrder, reportFailure };
}
