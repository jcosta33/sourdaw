import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';

import { keepAsExcerpt, rewriteAuditionRange } from '../../__tests__/measuredPreviewAuditionFixture';
import { tryPresetMatch } from '../../transformers/promptParser/parsing';
import {
    configureMetricGoalProject,
    metricGoalAudioBuffer,
    metricGoalProviderPlan,
    resetMetricGoalProject,
} from '../../useCases/__tests__/metricGoalWorkflowFixture';
import { moveTrackFader } from '../../useCases/__tests__/projectSaveFixture';
import { getAgentApprovalView } from '../../useCases/getAgentApprovalView';
import { generateToolPlanningOutcome } from '../../useCases/llmOrchestration/inference';
import { submitAdmittedPromptRequest } from '../../useCases/submitAdmittedPromptRequest';
import { MeasuredPreviewAudition } from '../views/MeasuredPreviewAudition';

const audio = vi.hoisted(() => ({ renderTrackSubgraphOffline: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    renderTrackSubgraphOffline: audio.renderTrackSubgraphOffline,
}));
vi.mock('../../useCases/llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../useCases/llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(),
}));
vi.mock('../../transformers/promptParser/parsing', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../transformers/promptParser/parsing')>()),
    tryPresetMatch: vi.fn(),
}));

registerDeviceEnginePorts();
registerSupportingServicePorts();

const PROMPT = 'make the drums punchier and measure it';
const RANGE = { startBeat: 4, endBeat: 8, sectionId: 'chorus' };

type RenderInput = Parameters<typeof renderTrackSubgraphOffline>[0];

function renderTrack(input: RenderInput): Promise<AudioBuffer> {
    const track = input.renderTracks.find((entry) => entry.id === input.targetTrackId);
    if (track === undefined) {
        throw new Error('Missing actual preview render target.');
    }
    const level = track.devices.reduce((total, device) => total + (device.parameterValues['gain-level'] ?? 0), 0);
    const amplitude = 0.5 * track.gain * 10 ** (level / 20);
    return Promise.resolve(metricGoalAudioBuffer((time) => amplitude * Math.sin(2 * Math.PI * 1000 * time), 2));
}

async function admitMeasuredSection() {
    const proposal = {
        schemaVersion: 1,
        items: [
            {
                id: 'lower-drums-gain',
                name: 'setDeviceParameter',
                arguments: { paramId: 'gain-level', value: -6 },
                selector: {
                    targetArgument: 'deviceId',
                    entity: 'device',
                    where: { name: 'Drums Gain' },
                    quantity: { unit: 'targets', exactly: 1 },
                },
            },
        ],
    };
    const turns = [
        [
            {
                id: 'measure-1',
                name: 'analysis.measure',
                arguments: {
                    scope: { kind: 'tracks', ids: ['drums'] },
                    range: { sectionId: 'chorus' },
                    metrics: ['integratedLoudness'],
                    subject: 'preview',
                    proposal,
                },
            },
        ],
        [
            {
                id: 'propose-1',
                name: 'command.batch.propose',
                arguments: {
                    commands: [],
                    compiledCallIds: ['measure-1'],
                    plan: metricGoalProviderPlan(PROMPT, ['drums-gain']),
                },
            },
        ],
    ];
    for (const toolCalls of turns) {
        vi.mocked(generateToolPlanningOutcome).mockResolvedValueOnce({
            status: 'complete',
            toolCalls,
            proposal: null,
            providerTurn: { provider: 'openai', assistantItems: null },
        });
    }
    const result = await submitAdmittedPromptRequest({
        prompt: PROMPT,
        source: 'prompt-bar',
        requiresConfirmation: true,
    });
    if (result.status !== 'awaiting-approval') {
        throw new Error(`Actual prompt admission failed: ${result.status}`);
    }
    return { confirmationId: result.confirmationId, targetId: 'drums' };
}

describe('receipt-backed measured comparison context', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureMetricGoalProject({
            label: 'measured comparison context',
            tracks: [
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                {
                    ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                    devices: [
                        {
                            id: 'drums-gain',
                            name: 'Drums Gain',
                            type: 'builtin-gain',
                            bypassed: false,
                            parameterValues: { 'gain-level': 0 },
                        },
                    ],
                },
                createTrack({ id: 'bass', name: 'Bass', kind: 'audio' }),
            ],
            sections: [{ id: 'chorus', name: 'Chorus', startBeat: 4, endBeat: 8, color: '#ffffff' }],
        });
        audio.renderTrackSubgraphOffline.mockReset().mockImplementation(renderTrack);
        vi.mocked(generateToolPlanningOutcome).mockReset();
        vi.mocked(tryPresetMatch).mockReturnValue([]);
    });
    afterEach(() => {
        cleanup();
        resetMetricGoalProject();
        vi.restoreAllMocks();
    });

    it(
        'renders admitted context, fallback and stale approval',
        async () => {
            const input = await admitMeasuredSection();
            const approval = getAgentApprovalView({ confirmationId: input.confirmationId });
            if (approval === null) {
                throw new Error('Missing genuine admitted approval.');
            }
            const selectedIntentGroupIds = approval.intentGroups.map((group) => group.id);
            expect(selectedIntentGroupIds.length).toBeGreaterThan(0);
            render(
                <MeasuredPreviewAudition
                    confirmationId={input.confirmationId}
                    selectedIntentGroupIds={selectedIntentGroupIds}
                    surface="chat"
                />
            );
            const complete = 'Plays the complete Chorus (beats 4–8)';
            expect(screen.getByText(complete)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
            expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

            await act(async () => {
                keepAsExcerpt(input, 1);
            });

            const excerpt = 'Plays an excerpt of Chorus (beats 4–8). The baseline excerpt lasts about 1 second.';
            expect(screen.queryByText(complete)).toBeNull();
            expect(screen.getByText(excerpt)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

            await act(async () => {
                rewriteAuditionRange(input, { ...RANGE, sectionId: 'conflicting-section' }, false);
            });

            const fallback = 'Plays the loudest 1 seconds of the measured part';
            expect(screen.queryByText(excerpt)).toBeNull();
            expect(screen.getByText(fallback)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
            expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

            await act(async () => {
                rewriteAuditionRange(input, RANGE, false);
            });
            expect(screen.getByText(excerpt)).toBeInTheDocument();

            await act(async () => {
                moveTrackFader('bass', 0.5);
            });

            expect(screen.queryByText(complete)).toBeNull();
            expect(screen.queryByText(excerpt)).toBeNull();
            expect(screen.queryByText(fallback)).toBeNull();
            expect(screen.getByText('Measure the exact current proposal before auditioning it.')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Baseline' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Proposal' })).toBeDisabled();
        },
        20_000
    );
});
