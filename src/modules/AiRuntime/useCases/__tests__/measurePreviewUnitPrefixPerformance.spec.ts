import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { fadingPhraseInNoise, PHRASE_SAMPLE_RATE } from '#/helpers/__tests__/phraseSignals';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { registerHandlerMap } from '#/modules/Command/stores';
import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../models/AgentResourceLimits';
import { agentResourceLimitsStore } from '../../stores/agentResourceLimitsStore';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { getProjectContext } from '../getProjectContext';
import { measurePreviewUnit, type PreviewUnitRead } from '../measurePreviewUnit';
import { type MeasurementUnit } from '../planMetricMeasurementRequests';

import { configureMetricGoalProject, metricGoalAudioBuffer, resetMetricGoalProject } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

type RenderInput = Parameters<typeof renderTrackSubgraphOffline>[0];

const RUN_ID = 'measure-preview-unit-prefix-performance';
const PROMPT = 'Cut the drum level by 3 dB, then split the take';
const DRUMS_GAIN_ID = 'drums-gain';
const RANGE = { startBeat: 0, endBeat: 8, sectionId: null };
const SUNG = fadingPhraseInNoise(0, -75);

function levelCut(): AppAction {
    return {
        type: 'setDeviceParameter',
        payload: { deviceId: DRUMS_GAIN_ID, paramId: 'gain-level', value: -3 },
    };
}

function splitTake(): AppAction {
    return { type: 'splitClip', payload: { clipId: 'drums-clip', beat: 2 } };
}

/** The drums take fades over steady room noise, so a different counted-frame reading gives a different figure. */
function renderDrums(request: RenderInput): Promise<AudioBuffer> {
    const drums = request.renderTracks.find((track) => track.id === 'drums');
    const levelDb = drums?.devices[0]?.parameterValues['gain-level'] ?? 0;
    return Promise.resolve(
        metricGoalAudioBuffer(
            (time) => (SUNG[Math.round(time * PHRASE_SAMPLE_RATE)] ?? 0) * 10 ** (levelDb / 20),
            SUNG.length / PHRASE_SAMPLE_RATE
        )
    );
}

function configureProject(): void {
    configureMetricGoalProject({
        label: RUN_ID,
        sections: [],
        tracks: [
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            {
                ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                clips: [
                    {
                        id: 'drums-clip',
                        trackId: 'drums',
                        name: 'Take',
                        type: 'midi',
                        audioBufferId: 'drums-buffer',
                        startBeat: 0,
                        endBeat: 4,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#ffffff',
                        locked: false,
                        muted: false,
                    },
                ],
                devices: [
                    {
                        id: DRUMS_GAIN_ID,
                        name: 'Drums Gain',
                        type: 'builtin-gain',
                        bypassed: false,
                        parameterValues: { 'gain-level': 0 },
                    },
                ],
            },
        ],
    });
}

function compileBatch(actions: readonly AppAction[]) {
    const compiled = compileAgentActionExecution({
        actions,
        actionLabels: actions.map((action) => action.type),
        context: getProjectContext(),
        intent: PROMPT,
        projectRevision: captureProjectRevision(),
        runId: RUN_ID,
        group: { groupId: 'group-prefix', groupLabel: PROMPT },
        requiresConfirmation: true,
    });
    const parsed = parseVersionedCommandBatchEnvelope(
        compiled.commandBatch.serialized,
        compiled.commandBatch.authority
    );
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    return parsed.envelope;
}

function measuredDynamicRange(read: PreviewUnitRead, side: 'baseline' | 'preview'): number {
    const entry = read.target[side].dynamicRangeEstimate;
    if (entry?.status !== 'measured' || typeof entry.value !== 'number') {
        throw new Error(`The ${side} dynamic range must be a measured number.`);
    }
    return entry.value;
}

beforeEach(() => {
    fillCommandRegisteredPorts();
    configureProject();
    registerHandlerMap(getAutomationHandlers());
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    audio.renderTrackSubgraphOffline.mockReset().mockImplementation(renderDrums);
    audio.renderOffline.mockReset().mockRejectedValue(new Error('A track-scoped measurement renders its subgraph.'));
    audio.renderOfflineInput.mockReset().mockRejectedValue(new Error('A measurement never renders source audio.'));
});

afterEach(() => {
    vi.restoreAllMocks();
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    resetMetricGoalProject();
});

describe('measurePreviewUnit on cumulative prefixes', () => {
    it('reads a processing-only prefix on the baseline frames and a split-clip prefix on its own', async () => {
        const processingEnvelope = compileBatch([levelCut()]);
        const changedEnvelope = compileBatch([levelCut(), splitTake()]);
        expect(changedEnvelope.baseRevision).toBe(processingEnvelope.baseRevision);
        expect(changedEnvelope.commands).toHaveLength(2);
        const revision = captureProjectRevision();

        const unit: MeasurementUnit = {
            subject: 'preview',
            scope: { kind: 'tracks', ids: ['drums'] },
            prefixes: ['processing', 'changed'],
            groups: [{ startBeat: RANGE.startBeat, endBeat: RANGE.endBeat, ranges: [RANGE] }],
            reads: [
                { prefix: 'processing', range: RANGE, metrics: ['dynamicRangeEstimate'], requestIndex: 0 },
                { prefix: 'changed', range: RANGE, metrics: ['dynamicRangeEstimate'], requestIndex: 1 },
            ],
        };
        const result = await measurePreviewUnit({
            unit,
            envelopes: new Map([
                ['processing', processingEnvelope],
                ['changed', changedEnvelope],
            ]),
            projectRevision: revision,
            sections: [],
            preview: {
                context: getProjectContext(),
                prompt: PROMPT,
                runId: RUN_ID,
                readCreativeAuthority: () => undefined,
            },
            audition: { batchContentHash: 'whole-batch-not-this-unit', pairsSharing: 1 },
        });
        if (result.status !== 'measured') {
            throw new Error(`The preview unit did not measure: ${JSON.stringify(result.failure)}`);
        }

        expect(audio.renderTrackSubgraphOffline).toHaveBeenCalledTimes(3);
        expect(result.reads.map((read) => read.prefix)).toEqual(['processing', 'changed']);
        expect(result.reads.map((read) => read.commands.map((command) => command.operation))).toEqual([
            ['setDeviceParameter'],
            ['setDeviceParameter', 'splitClip'],
        ]);
        const [processing, changed] = result.reads;
        if (processing === undefined || changed === undefined) {
            throw new Error('Both prefix reads must be reported.');
        }
        expect([processing.prefix, changed.prefix]).toEqual(['processing', 'changed']);

        // Both preview documents render the same -3 dB take. Only the split clip's prefix reads its own frames.
        expect(measuredDynamicRange(processing, 'baseline')).toBeCloseTo(41.18, 1);
        expect(measuredDynamicRange(processing, 'preview')).toBeCloseTo(41.18, 1);
        expect(measuredDynamicRange(changed, 'baseline')).toBeCloseTo(41.18, 1);
        expect(measuredDynamicRange(changed, 'preview')).toBeCloseTo(37.44, 1);
    });
});
