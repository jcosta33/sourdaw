import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    applyGain,
    compress,
    fadingPhraseInNoise,
    PHRASE_SAMPLE_RATE,
    phrasesWithFades,
    phrasesWithGaps,
} from '#/helpers/__tests__/phraseSignals';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { registerHandlerMap } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getProjectContext } from '../getProjectContext';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { prepareMetricGoalPreview } from '../prepareMetricGoalPreview';
import { validateAgentRiskApproval } from '../validateAgentRiskApproval';

import { configureMetricGoalProject, metricGoalAudioBuffer, resetMetricGoalProject } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

type RenderInput = Parameters<typeof renderTrackSubgraphOffline>[0];

const RUN_ID = 'perceptual-constraint-dynamic-range';
const PROMPT = 'Lower the Vocal Trim and keep the vocal intimate';

/**
 * What a validated structured reading of "keep the vocal intimate" carries: the
 * invariant holds both the level and the estimated dynamic range of the vocal.
 */
const VOCAL_INTIMACY: PerceptualConstraintReading = {
    constraints: [
        {
            constraintId: 'vocal-intimacy-v1',
            clause: 'keep the vocal intimate',
            scope: { kind: 'tracks', trackIds: ['vocal'] },
            protection: { kind: 'exclude-dimension', dimension: 'ambience' },
        },
    ],
    unsupported: [],
};

function clip(trackId: string) {
    return {
        id: `${trackId}-clip`,
        trackId,
        name: 'Take',
        type: 'audio' as const,
        audioBufferId: `${trackId}-buffer`,
        startBeat: 0,
        endBeat: 4,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function configureProject(): void {
    configureMetricGoalProject({
        label: RUN_ID,
        tracks: [
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            {
                ...createTrack({ id: 'vocal', name: 'Vocal', kind: 'audio' }),
                clips: [clip('vocal')],
                devices: [
                    {
                        id: 'vocal-trim',
                        name: 'Vocal Trim',
                        type: 'builtin-gain',
                        bypassed: false,
                        parameterValues: { 'gain-level': 0 },
                    },
                ],
            },
        ],
        sections: [],
    });
}

/** The vocal at its trim level: a 1 kHz tone. */
function renderVocal(input: RenderInput): AudioBuffer {
    const track = input.renderTracks.find((candidate) => candidate.id === input.targetTrackId);
    if (track === undefined) {
        throw new Error('The render target is absent.');
    }
    const gain = 10 ** ((track.devices[0]?.parameterValues['gain-level'] ?? 0) / 20);
    return metricGoalAudioBuffer(
        (time) => 0.5 * gain * Math.sin(2 * Math.PI * 1000 * time),
        (input.endBeat - input.startBeat) / 2
    );
}

/** `samples` with the make-up gain that brings its RMS to that of `reference`. */
function atLevelOf(samples: Float32Array, reference: Float32Array): Float32Array {
    const energy = (signal: Float32Array) => signal.reduce((sum, sample) => sum + sample * sample, 0);
    const gain = Math.sqrt(energy(reference) / energy(samples));
    return samples.map((sample) => sample * gain);
}

function setParameter(deviceId: string, paramId: string, value: number): AppAction {
    return { type: 'setDeviceParameter', payload: { deviceId, paramId, value } };
}

function compile(prompt: string, actions: AppAction[]) {
    return compileAgentActionExecution({
        actions,
        actionLabels: actions.map((action) => action.type),
        context: getProjectContext(),
        intent: prompt,
        projectRevision: captureProjectRevision(),
        runId: RUN_ID,
        group: { groupId: 'perceptual-constraint-group', groupLabel: prompt },
        requiresConfirmation: true,
        recordedConstraints: VOCAL_INTIMACY,
    });
}

async function measureBeforeApproval(prompt: string, compiled: ReturnType<typeof compile>) {
    const state = metricGoalStateCodec(compiled.metricGoalState);
    if (state === null) {
        throw new Error('The compiled batch carries no metric goal state.');
    }
    const refreshed = await prepareMetricGoalPreview({
        state,
        commandBatch: compiled.commandBatch,
        context: getProjectContext(),
        prompt,
        runId: RUN_ID,
    });
    const approval = compileAgentRiskApproval({
        commandBatch: compiled.commandBatch,
        requireExplicitApproval: true,
        metricGoalState: JSON.stringify(refreshed.state),
    });
    return {
        evaluation: evaluateMetricGoalAdmission({
            state: refreshed.state,
            commandBatch: compiled.commandBatch,
            currentRevision: captureProjectRevision(),
        }),
        confirm: validateAgentRiskApproval({
            approval,
            commandBatch: compiled.commandBatch,
            currentRevision: captureProjectRevision(),
        }),
    };
}

beforeEach(() => {
    configureProject();
    registerHandlerMap(getAutomationHandlers());
    audio.renderTrackSubgraphOffline.mockReset().mockImplementation(async (input: RenderInput) => renderVocal(input));
    audio.renderOffline.mockReset().mockImplementation(async () => {
        throw new Error('A track-scoped constraint must not render the master.');
    });
    audio.renderOfflineInput.mockReset().mockImplementation(async () => {
        throw new Error('A constraint must be measured on its rendered scope, never on source audio.');
    });
    const revision = captureProjectRevision();
    expect(
        agentRunLifecycle.create({ runId: RUN_ID, request: 'constraint', mode: 'apply', createdRevision: revision })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
});

afterEach(() => {
    vi.restoreAllMocks();
    resetMetricGoalProject();
});

describe('a measured hold on the dynamic range estimate', () => {
    it('rejects a preview that compresses a vocal with gaps at an unchanged level, naming its dynamic range', async () => {
        // One phrase and the 2 s gap after it.
        const dry = phrasesWithGaps(2).slice(0, 5 * PHRASE_SAMPLE_RATE);
        const wet = atLevelOf(compress(dry), dry);
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            const trim = input.renderTracks
                .find((track) => track.id === 'vocal')
                ?.devices.find((device) => device.id === 'vocal-trim')?.parameterValues['gain-level'];
            const sung = trim === 0 ? dry : wet;
            return metricGoalAudioBuffer(
                (time) => sung[Math.round(time * PHRASE_SAMPLE_RATE)] ?? 0,
                sung.length / PHRASE_SAMPLE_RATE
            );
        });
        const compiled = compile(PROMPT, [setParameter('vocal-trim', 'gain-level', -1)]);

        const { evaluation, confirm } = await measureBeforeApproval(PROMPT, compiled);

        const rms = evaluation.criteria.find((criterion) => criterion.metricId === 'rms');
        expect(Math.abs((rms?.baseline[0] ?? 0) - (rms?.observed[0] ?? 100))).toBeLessThan(0.5);
        expect(evaluation).toMatchObject({ status: 'blocked', failure: 'out-of-tolerance' });
        expect(evaluation.reason).toMatch(/“keep the vocal intimate”: estimated dynamic range on “Vocal” moved from/u);
        const range = evaluation.criteria.find((criterion) => criterion.metricId === 'dynamicRangeEstimate');
        expect(range?.baseline[0]).toBeCloseTo(13.04, 1);
        expect(range?.observed[0]).toBeCloseTo(6.65, 1);
        expect(confirm.status).toBe('invalid');
    });

    it('does not count a plain level cut as a dynamic range change on a vocal with fading phrases', async () => {
        // One phrase, its 150 ms fade and the rest of the 2 s gap.
        const dry = phrasesWithFades(0.15, 2).slice(0, 5 * PHRASE_SAMPLE_RATE);
        const wet = applyGain(dry, -3);
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            const trim = input.renderTracks
                .find((track) => track.id === 'vocal')
                ?.devices.find((device) => device.id === 'vocal-trim')?.parameterValues['gain-level'];
            const sung = trim === 0 ? dry : wet;
            return metricGoalAudioBuffer(
                (time) => sung[Math.round(time * PHRASE_SAMPLE_RATE)] ?? 0,
                sung.length / PHRASE_SAMPLE_RATE
            );
        });
        const compiled = compile(PROMPT, [setParameter('vocal-trim', 'gain-level', -3)]);

        const { evaluation } = await measureBeforeApproval(PROMPT, compiled);

        const range = evaluation.criteria.find((criterion) => criterion.metricId === 'dynamicRangeEstimate');
        expect(range?.baseline[0]).toBeCloseTo(39.31, 1);
        expect(range?.observed[0]).toBeCloseTo(39.31, 1);
        expect(range?.status).toBe('verified');
    });

    it('reads a moved vocal take on its own frames, not where the baseline sang', async () => {
        const dry = fadingPhraseInNoise(0, -75);
        const moved = fadingPhraseInNoise(0.5, -75);
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            const take = input.renderTracks.find((track) => track.id === 'vocal')?.clips[0];
            const sung = take?.startBeat === 0 ? dry : moved;
            return metricGoalAudioBuffer(
                (time) => sung[Math.round(time * PHRASE_SAMPLE_RATE)] ?? 0,
                sung.length / PHRASE_SAMPLE_RATE
            );
        });
        const prompt = 'Move the Vocal take and keep the vocal intimate';
        const compiled = compile(prompt, [
            { type: 'moveClip', payload: { clipId: 'vocal-clip', trackId: 'vocal', startBeat: 1 } },
        ]);

        const { evaluation } = await measureBeforeApproval(prompt, compiled);

        const range = evaluation.criteria.find((criterion) => criterion.metricId === 'dynamicRangeEstimate');
        expect(range?.baseline[0]).toBeCloseTo(41.18, 1);
        expect(range?.observed[0]).toBeCloseTo(40.62, 1);
        expect(range?.status).toBe('verified');
    });
});
