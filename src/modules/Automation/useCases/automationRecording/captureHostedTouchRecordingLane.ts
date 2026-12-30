import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { automationStore } from '../../stores/automationStore';

import { findEnabledTrackAutomationLane } from './findEnabledTrackAutomationLane';
import { recordingLifecycle } from './withheldTouchTerminalState';

export function captureHostedTouchRecordingLane(trackId: string, parameterId: string, laneId: string) {
    const root = captureProjectRootIdentity();
    if (!root || !findEnabledTrackAutomationLane(trackId, parameterId, laneId)) {
        return undefined;
    }
    const generation = recordingLifecycle.generation;
    let eligible = true;
    function isEligible(): boolean {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        if (
            captureProjectRootIdentity() !== root ||
            recordingLifecycle.generation !== generation ||
            !track ||
            track.disabled ||
            track.frozen ||
            !findEnabledTrackAutomationLane(trackId, parameterId, laneId)
        ) {
            eligible = false;
        }
        return eligible;
    }
    const subscriptions = [automationStore.subscribe(isEligible), trackStore.subscribe(isEligible)];
    return {
        laneId,
        isEligible,
        dispose: () => {
            for (const unsubscribe of subscriptions) {
                unsubscribe();
            }
        },
        retire: () => {
            eligible = false;
        },
    };
}
