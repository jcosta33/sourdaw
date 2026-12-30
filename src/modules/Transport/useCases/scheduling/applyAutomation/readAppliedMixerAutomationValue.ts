import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { schedulerSession } from '../../playheadScheduler/schedulerSession';

import { automationState } from './automationState';

export type MixerAutomationParameter = 'gain' | 'pan';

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

    if (parameter === 'gain') {
        return automationState.appliedMixerGains.get(trackId);
    }
    return automationState.appliedMixerPans.get(trackId);
}
