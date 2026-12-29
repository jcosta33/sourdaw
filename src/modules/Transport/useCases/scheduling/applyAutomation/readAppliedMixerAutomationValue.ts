import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { schedulerSession } from '../../playheadScheduler/schedulerSession';

import { appliedMixerValues, type MixerAutomationParameter } from './appliedMixerValues';
import { automationState } from './automationState';

export function readAppliedMixerAutomationValue(
    trackId: string,
    parameter: MixerAutomationParameter
): number | undefined {
    if (
        automationState.rootIdentity !== captureProjectRootIdentity() ||
        automationState.schedulerGeneration !== schedulerSession.generation
    ) {
        return undefined;
    }

    const applied = appliedMixerValues.get(trackId)?.get(parameter);
    if (!applied) {
        return undefined;
    }

    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track || track.automationMode !== 'read') {
        return undefined;
    }

    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === applied.laneId);
    if (
        !lane ||
        lane.trackId !== trackId ||
        lane.parameterId !== parameter ||
        !lane.enabled ||
        (lane.points.length === 0 && !lane.linkedLaneId)
    ) {
        return undefined;
    }

    return applied.value;
}
