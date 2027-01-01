import { type Mock, afterEach, beforeEach, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createTrack } from '#/modules/Arrangement/useCases';

import { aiBackendPreferenceStore } from '../../stores/aiBackendPreferenceStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';

import { configureMetricGoalProject, resetMetricGoalProject } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

export const PROMPT = 'Make Lead Vocal warmer over Chorus';
export const SECTION_ID = 'private-warm-vocal-section';
export const RUN_ID = 'measured-warm-vocal';
export const RISK_POLICY_MISMATCH = 'The approved trust mode or risk policy no longer matches.';

export type MeasuredPlanAudioMock = {
    renderTrackSubgraphOffline: Mock;
    renderOffline: Mock;
    renderOfflineInput: Mock;
    updateDeviceParam: Mock;
};

export function registerPlanWithMeasurementsHooks(audio: MeasuredPlanAudioMock): void {
    beforeEach(() => {
        configureMetricGoalProject({
            label: 'measured warm vocal',
            tracks: [
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                createTrack({ id: 'vocal', name: 'Lead Vocal', kind: 'audio' }),
            ],
            sections: [{ id: SECTION_ID, name: 'Chorus', startBeat: 0, endBeat: 4, color: '#ffffff' }],
        });
        aiBackendPreferenceStore.set('auto');
        vi.mocked(generateToolPlanningOutcome).mockReset();
        for (const port of Object.values(audio)) {
            port.mockReset();
        }
        audio.renderOffline.mockImplementation(async () => {
            throw new Error('Named vocal must use its isolated project render.');
        });
        audio.renderOfflineInput.mockImplementation(async () => {
            throw new Error('Named vocal must use its isolated preview render.');
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        aiBackendPreferenceStore.set('auto');
        resetMetricGoalProject();
    });
}

/** What the approval card shows as moved for `confirmationId`: the oracle the plan's audible claim must equal. */
export function movedFiguresOnCard(confirmationId: string) {
    return (getAgentApprovalView({ confirmationId })?.measuredPreview?.targets ?? []).flatMap((target) =>
        target.metrics.flatMap((metric) => {
            if (
                metric.baseline === null ||
                metric.preview === null ||
                metric.delta === null ||
                metric.delta.value === 0
            ) {
                return [];
            }
            return [
                {
                    targetId: target.targetId,
                    targetKind: target.targetKind,
                    range: getAgentApprovalView({ confirmationId })?.measuredPreview?.range,
                    metricId: metric.metricId,
                    baseline: metric.baseline,
                    preview: metric.preview,
                    delta: metric.delta,
                },
            ];
        })
    );
}

export function planAudible() {
    return agentRunLifecycle.get(RUN_ID)?.plan?.expectedImpact.audible;
}

export const MODES = [
    'matched',
    'contradicted',
    'render-failed',
    'two-recipes',
    'two-recipes-parameter-drift',
    'two-recipes-order-drift',
    'stopped-repreview',
    'project-edited-repreview',
    'project-saved-repreview',
    'project-edited-saved-repreview',
    'configuration-replaced-repreview',
    'two-recipes-subset',
] as const;
export type Mode = (typeof MODES)[number];

/** Whether a measurement bound to the card exists for the claim to verify against. */
export const EXPECTED_VERIFICATION = {
    matched: 'measured',
    contradicted: 'measured',
    'render-failed': null,
    'two-recipes': 'measured',
    'two-recipes-parameter-drift': 'measured',
    'two-recipes-order-drift': 'measured',
    'stopped-repreview': 'measured',
    'project-edited-repreview': 'measured',
    'project-saved-repreview': 'measured',
    'project-edited-saved-repreview': 'measured',
    'configuration-replaced-repreview': 'measured',
    'two-recipes-subset': 'measured',
} as const satisfies Record<Mode, 'measured' | null>;

/**
 * What the plan lists as observed once the first card is persisted: the figures the card shows as moved
 * wherever that card carries a bound preview in which a metric moved, and nothing where it carries none,
 * or one in which nothing moved (the contradicted render changes no figure). The plan's claim itself is
 * `predicted` in every mode, because the request is perceptual.
 */
export const EXPECTED_OBSERVED = {
    matched: 'measured',
    contradicted: 'not-claimed',
    'render-failed': 'not-claimed',
    'two-recipes': 'measured',
    'two-recipes-parameter-drift': 'measured',
    'two-recipes-order-drift': 'measured',
    'stopped-repreview': 'measured',
    'project-edited-repreview': 'measured',
    'project-saved-repreview': 'measured',
    'project-edited-saved-repreview': 'measured',
    'configuration-replaced-repreview': 'measured',
    'two-recipes-subset': 'measured',
} as const satisfies Record<Mode, 'measured' | 'not-claimed'>;
