import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    initEngineDeviceCollaborators,
    readAudioEngine,
    removeTrackStrip,
    type renderOffline,
    type renderTrackSubgraphOffline,
} from '#/modules/AudioEngine/useCases';
import { registerHandlerMap } from '#/modules/Command/stores';
import { setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import { settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../models/AgentResourceLimits';
import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { BRIEF_COMMAND_COUNT } from '../../models/VibeRunBriefPosition';
import { agentResourceLimitsStore } from '../../stores/agentResourceLimitsStore';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { readScheduledVibeRunPlan } from '../../validators/readScheduledVibeRunPlan';
import { groundVibeRunBatch } from '../agentRequestOrchestration/groundVibeRunBatch';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { getBriefMixIntentCatalog } from '../getBriefMixIntentCatalog';
import { getProjectContext } from '../getProjectContext';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { readBriefMixIntent } from '../readBriefMixIntent';
import { planVibeRunSchedule } from '../vibeRun/planVibeRunSchedule';
import { prepareVibeRunSchedule } from '../vibeRun/prepareVibeRunSchedule';

import { landProjectEdit } from './landProjectEdit';
import { configureMetricGoalProject, metricGoalAudioBuffer, resetMetricGoalProject } from './metricGoalWorkflowFixture';
import {
    SECONDS_PER_BEAT,
    VIBE_BRIEF_REVISION,
    VIBE_TEMPO,
    renderVibeTimeline,
    vibeTrack,
    type VibeRenderInput,
    type VibeTrackSpec,
} from './vibeRunProjectFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

const DRUMS_ID = 'track-drums';
const BASS_ID = 'track-bass';
const VOCAL_ID = 'track-vocal';
const GUITAR_ID = 'track-guitar';
const MASTER_ID = 'master';

const TRACK_SPECS: readonly VibeTrackSpec[] = [
    { id: DRUMS_ID, name: 'Drums', role: 'drums' },
    { id: BASS_ID, name: 'Bass', role: 'bass' },
    { id: VOCAL_ID, name: 'Vocals', role: 'lead vocal' },
    { id: GUITAR_ID, name: 'Guitar', role: 'guitar' },
];

const LOCAL_DEFAULTS = { source: 'catalogue-defaults', reason: 'local-backend', detail: '' } as const;
const SONG_BEATS = 8;

type MasterRenderInput = Parameters<typeof renderOffline>[0];

vi.hoisted(() => {
    const OriginalAudioContext = globalThis.AudioContext;
    const createAudioParam = (value: number) => ({
        value,
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
        exponentialRampToValueAtTime: () => undefined,
        setTargetAtTime: () => undefined,
        cancelScheduledValues: () => undefined,
    });
    const createNode = () => ({
        connect: (destination: unknown) => destination,
        disconnect: () => undefined,
    });
    function AudioContextWithDeviceNodes(options?: AudioContextOptions): AudioContext {
        const context = new OriginalAudioContext(options);
        return Object.assign(context, {
            currentTime: 0,
            createStereoPanner: () => ({ ...createNode(), pan: createAudioParam(0) }),
            createBiquadFilter: () => ({
                ...createNode(),
                type: 'lowpass',
                frequency: createAudioParam(350),
                Q: createAudioParam(1),
                gain: createAudioParam(0),
                detune: createAudioParam(0),
            }),
        });
    }
    Object.defineProperty(globalThis, 'AudioContext', {
        configurable: true,
        writable: true,
        value: AudioContextWithDeviceNodes,
    });
    const OriginalAudioWorkletNode = globalThis.AudioWorkletNode;
    class AudioWorkletNodeWithClosablePort extends OriginalAudioWorkletNode {
        constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
            super(context, name, options);
            if (typeof this.port.close !== 'function') {
                Object.defineProperty(this.port, 'close', { configurable: true, value: () => undefined });
            }
        }
    }
    Object.defineProperty(globalThis, 'AudioWorkletNode', {
        configurable: true,
        writable: true,
        value: AudioWorkletNodeWithClosablePort,
    });
});

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn<typeof renderTrackSubgraphOffline>(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

function renderMasterBuffer(options: MasterRenderInput): AudioBuffer {
    const startSeconds = (options.startBeat ?? 0) * SECONDS_PER_BEAT;
    const durationSeconds = options.durationBeats * SECONDS_PER_BEAT;
    const sampleRate = options.sampleRate ?? 8000;
    return metricGoalAudioBuffer(
        (time) => {
            const song = startSeconds + time;
            return 0.4 * Math.sin(2 * Math.PI * 100 * song) + 0.2 * Math.sin(2 * Math.PI * 3000 * song);
        },
        durationSeconds,
        sampleRate
    );
}

function seedBriefWithTracks() {
    const tracks = [
        ...TRACK_SPECS.map((spec) => vibeTrack(spec, SONG_BEATS)),
        createTrack({ id: MASTER_ID, name: 'Master', kind: 'master' }),
    ];
    configureMetricGoalProject({
        label: 'vibe-run-constraint-omissions',
        tempo: VIBE_TEMPO,
        tracks,
        sections: [],
    });
    registerHandlerMap(getProjectHandlers());
    initEngineDeviceCollaborators();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' as const }),
        clear: () => undefined,
    });
    clearAiHistory();
    setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
    landProjectEdit(() => {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            productionBrief: {
                ...structuredClone(defaultProjectStoreState.productionBrief),
                revision: VIBE_BRIEF_REVISION,
                createdAt: 100,
                updatedAt: 100,
                trackRoles: TRACK_SPECS.map((track) => ({
                    id: `role-${track.id}`,
                    trackId: track.id,
                    role: track.role,
                    createdAt: 100,
                })),
            },
        });
    });
}

function createRun(prompt: string, limits: Record<string, number> = {}) {
    const runId = `run-${crypto.randomUUID()}`;
    const revision = settlePendingProjectWritesAndCaptureRevision();
    const created = agentRunLifecycle.create({
        runId,
        request: prompt,
        mode: 'macro',
        createdRevision: revision,
        budgets: { limits, consumed: {} },
    });
    expect(created).toEqual({ status: 'created' });
    return { runId, revision };
}

function requireMixIntent(descriptors: readonly string[]) {
    const mixIntent = readBriefMixIntent({
        catalogId: getBriefMixIntentCatalog().catalogId,
        requestedDescriptors: descriptors,
    });
    if (mixIntent === null) {
        throw new TypeError(`Expected valid mix intent for ${descriptors.join(', ')}`);
    }
    return mixIntent;
}

const LOW_END_UNTOUCHED_READING: PerceptualConstraintReading = {
    constraints: [
        {
            constraintId: 'low-end-untouched-v1',
            clause: "don't touch the low end",
            scope: { kind: 'mix' },
            protection: { kind: 'exclude-dimension', dimension: 'low-frequency-band' },
        },
    ],
    unsupported: [],
};

beforeEach(() => {
    fillCommandRegisteredPorts();
    seedBriefWithTracks();
    audio.renderTrackSubgraphOffline
        .mockReset()
        .mockImplementation(async (input: VibeRenderInput) => renderVibeTimeline(input, () => 1));
    audio.renderOffline
        .mockReset()
        .mockImplementation(async (options: MasterRenderInput) => renderMasterBuffer(options));
    audio.renderOfflineInput
        .mockReset()
        .mockImplementation(async (_source, options: MasterRenderInput) => renderMasterBuffer(options));
});

afterEach(() => {
    for (const id of [DRUMS_ID, BASS_ID, VOCAL_ID, GUITAR_ID, MASTER_ID]) {
        removeTrackStrip(id);
    }
    readAudioEngine().setUseCaseDeviceCollaborators(null);
    agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    clearAiHistory();
    resetMetricGoalProject();
    vi.restoreAllMocks();
});

describe('vibe run partial constraint omissions', () => {
    it('omits clashing warm recipes while scheduling surviving punchy batches and preserving post-measurement holds', async () => {
        const prompt = "make this warm and punchy, don't touch the low end";
        const { runId, revision } = createRun(prompt);
        const context = getProjectContext();
        const brief = context.productionBrief;
        if (brief === undefined) {
            throw new TypeError('Expected seeded production brief');
        }

        const planned = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(runId)!.budgets,
            mixIntent: requireMixIntent(['warm', 'punchy']),
            runId,
            sourceRevision: revision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(runId),
            priorReceipts: [],
            reading: LOW_END_UNTOUCHED_READING,
        });

        expect(planned.status).toBe('scheduled');
        if (planned.status !== 'scheduled') {
            throw new TypeError('Expected scheduled vibe run');
        }

        const storedPlan = readScheduledVibeRunPlan(planned.schedule.serializedPlan);
        expect(storedPlan?.schemaVersion).toBe(2);
        if (storedPlan?.schemaVersion !== 2) {
            throw new TypeError('Expected schemaVersion 2 measured plan');
        }

        expect(storedPlan.batches.map((batch) => batch.ordinal)).toEqual([1, 2, 3, 4, 5]);
        expect(storedPlan.batches.map((batch) => batch.objective.descriptors)).toEqual([
            ['punchy'],
            ['punchy'],
            ['punchy'],
            ['punchy'],
            ['punchy'],
        ]);
        expect(storedPlan.batches.flatMap((batch) => batch.targetIds)).toEqual([
            DRUMS_ID,
            VOCAL_ID,
            BASS_ID,
            GUITAR_ID,
            MASTER_ID,
        ]);

        expect(planned.schedule.total).toBe(6);
        expect(planned.schedule.slices.map((slice) => slice.position)).toEqual([1, 2, 3, 4, 5, 6]);
        const expectedCommands =
            BRIEF_COMMAND_COUNT + storedPlan.batches.reduce((sum, batch) => sum + batch.commandCount, 0);
        expect(planned.schedule.totalCommands).toBe(expectedCommands);
        expect(planned.schedule.recordedConstraints).toEqual(LOW_END_UNTOUCHED_READING);

        const joinedLines = planned.lines.join('\n');
        expect(joinedLines).toContain(
            'Left out warm on Master: it would move frequency-band energy (bass), which conflicts with "don\'t touch the low end".'
        );
        expect(joinedLines).toContain(
            'Left out warm on Drums: it edits the low end, which conflicts with "don\'t touch the low end".'
        );
        expect(joinedLines).toContain(
            'Left out warm on Bass: it edits the low end, which conflicts with "don\'t touch the low end".'
        );
        expect(joinedLines).toContain(
            'Left out warm on Vocals: it edits the low end, which conflicts with "don\'t touch the low end".'
        );
        expect(joinedLines).toContain(
            'Left out warm on Guitar: it edits the low end, which conflicts with "don\'t touch the low end".'
        );
        expect(joinedLines).toContain('Batch 2 of 6: punchy drums — Drums');
        expect(joinedLines).toContain('Batch 6 of 6: punchy master — Master');

        const run = agentRunLifecycle.get(runId)!;
        const scheduleForRun = {
            ...planned.schedule,
            interactionMode: 'apply' as const,
            trustCeiling: 'apply-reversible' as const,
        };
        for (const position of [2, 3, 4, 5, 6]) {
            const grounded = groundVibeRunBatch(run, scheduleForRun, position, LOCAL_DEFAULTS);
            expect(grounded.status).toBe('grounded');
            if (grounded.status !== 'grounded') {
                throw new TypeError(`Expected batch at position ${String(position)} to ground`);
            }
            const compiled = compileAgentActionExecution({
                actions: grounded.result.actions,
                actionCommandGraph: grounded.result.actionCommandGraph,
                actionLabels: grounded.result.actions.map((action) => action.type),
                context: grounded.context,
                group: { groupId: `grp-${String(position)}`, groupLabel: 'Punchy batch' },
                intent: grounded.result.rawText,
                projectRevision: grounded.revision,
                runId,
                requiresConfirmation: true,
                metricGoalState: grounded.result.metricGoalState,
                schedulePosition: position,
                recordedConstraints:
                    grounded.result.batchSchedule?.kind === 'vibe-run'
                        ? grounded.result.batchSchedule.recordedConstraints
                        : undefined,
            });
            const goalState = metricGoalStateCodec(compiled.metricGoalState);
            const constraintAuthority = goalState?.authorities.find(
                (authority) => authority.origin === 'perceptual-constraint-reader'
            );
            expect(constraintAuthority).toBeDefined();
            expect(constraintAuthority?.goals).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        metricId: 'frequencyBandEnergy',
                        band: 'bass',
                        targetIds: ['master'],
                        relation: 'hold',
                        source: {
                            kind: 'constraint',
                            constraintId: 'low-end-untouched-v1',
                            clause: "don't touch the low end",
                        },
                    }),
                ])
            );
        }
    });

    it('returns unscheduled with clear omission lines when every requested character conflicts with a constraint', async () => {
        const prompt = "make it warmer, don't touch the low end";
        const { runId, revision } = createRun(prompt);
        const context = getProjectContext();
        const brief = context.productionBrief;
        if (brief === undefined) {
            throw new TypeError('Expected seeded production brief');
        }

        const planned = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(runId)!.budgets,
            mixIntent: requireMixIntent(['warm']),
            runId,
            sourceRevision: revision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(runId),
            priorReceipts: [],
            reading: LOW_END_UNTOUCHED_READING,
        });

        expect(planned.status).toBe('unscheduled');
        if (planned.status !== 'unscheduled') {
            throw new TypeError('Expected unscheduled status');
        }
        const text = planned.lines.join('\n');
        expect(text).toContain(
            'No batches were scheduled after the brief: every requested change conflicts with the constraints the request holds.'
        );
        expect(text).toContain(
            'Left out warm on Master: it would move frequency-band energy (bass), which conflicts with "don\'t touch the low end".'
        );
    });

    it('omits vocal-punchy under a track-scoped vocal intimacy hold while keeping vocal-warm and other tracks', async () => {
        const prompt = 'make this warm and punchy, keep the vocal intimate';
        const { runId, revision } = createRun(prompt);
        const context = getProjectContext();
        const brief = context.productionBrief;
        if (brief === undefined) {
            throw new TypeError('Expected seeded production brief');
        }
        const vocalIntimacyReading: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'vocal-intimacy-v1',
                    clause: 'keep the vocal intimate',
                    scope: { kind: 'tracks', trackIds: [VOCAL_ID] },
                    protection: { kind: 'exclude-dimension', dimension: 'ambience' },
                },
            ],
            unsupported: [],
        };

        const planned = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(runId)!.budgets,
            mixIntent: requireMixIntent(['warm', 'punchy']),
            runId,
            sourceRevision: revision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(runId),
            priorReceipts: [],
            reading: vocalIntimacyReading,
        });

        expect(planned.status).toBe('scheduled');
        if (planned.status !== 'scheduled') {
            throw new TypeError('Expected scheduled vibe run');
        }

        const storedPlan = readScheduledVibeRunPlan(planned.schedule.serializedPlan);
        expect(storedPlan?.schemaVersion).toBe(2);
        if (storedPlan?.schemaVersion !== 2) {
            throw new TypeError('Expected schemaVersion 2 measured plan');
        }

        const vocalBatch = storedPlan.batches.find((batch) => batch.targetIds.includes(VOCAL_ID));
        expect(vocalBatch?.targets).toEqual([
            expect.objectContaining({
                targetId: VOCAL_ID,
                recipeIds: ['vocal-warm'],
            }),
        ]);
        expect(vocalBatch?.objective.descriptors).toEqual(['warm']);

        for (const id of [DRUMS_ID, BASS_ID, GUITAR_ID, MASTER_ID]) {
            const batch = storedPlan.batches.find((candidate) => candidate.targetIds.includes(id));
            expect(batch?.objective.descriptors).toEqual(['warm', 'punchy']);
        }

        expect(planned.lines.join('\n')).toContain(
            'Left out punchy on Vocals: it would move RMS level, which conflicts with "keep the vocal intimate".'
        );
    });

    it('omits master-dark under a measured brightness hold while keeping master-punchy and track batches', async () => {
        const prompt = 'make this dark and punchy, keep brightness steady';
        const { runId, revision } = createRun(prompt);
        const context = getProjectContext();
        const brief = context.productionBrief;
        if (brief === undefined) {
            throw new TypeError('Expected seeded production brief');
        }
        const brightnessHeldReading: PerceptualConstraintReading = {
            constraints: [
                {
                    constraintId: 'brightness-held-v1',
                    clause: 'keep brightness steady',
                    scope: { kind: 'mix' },
                    protection: { kind: 'measured' },
                },
            ],
            unsupported: [],
        };

        const planned = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(runId)!.budgets,
            mixIntent: requireMixIntent(['dark', 'punchy']),
            runId,
            sourceRevision: revision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(runId),
            priorReceipts: [],
            reading: brightnessHeldReading,
        });

        expect(planned.status).toBe('scheduled');
        if (planned.status !== 'scheduled') {
            throw new TypeError('Expected scheduled vibe run');
        }
        expect(planned.schedule.recordedConstraints).toEqual(brightnessHeldReading);

        const storedPlan = readScheduledVibeRunPlan(planned.schedule.serializedPlan);
        expect(storedPlan?.schemaVersion).toBe(2);
        if (storedPlan?.schemaVersion !== 2) {
            throw new TypeError('Expected schemaVersion 2 measured plan');
        }

        expect(storedPlan.batches.map((batch) => batch.ordinal)).toEqual([1, 2, 3, 4, 5]);
        const masterBatch = storedPlan.batches.find((batch) => batch.targetIds.includes(MASTER_ID));
        expect(masterBatch?.targets).toEqual([
            expect.objectContaining({
                targetId: MASTER_ID,
                recipeIds: ['master-punchy'],
            }),
        ]);
        expect(masterBatch?.objective.descriptors).toEqual(['punchy']);

        for (const id of [DRUMS_ID, BASS_ID, VOCAL_ID, GUITAR_ID]) {
            const batch = storedPlan.batches.find((candidate) => candidate.targetIds.includes(id));
            expect([...(batch?.objective.descriptors ?? [])].toSorted()).toEqual(['dark', 'punchy']);
        }

        expect(planned.lines.join('\n')).toContain(
            'Left out dark on Master: it would move spectral centroid, which conflicts with "keep brightness steady".'
        );
    });

    it('fits a tight maxCommands budget once clashing recipes are omitted', async () => {
        const prompt = "make this warm and punchy, don't touch the low end";
        const context = getProjectContext();
        const brief = context.productionBrief;
        if (brief === undefined) {
            throw new TypeError('Expected seeded production brief');
        }
        const mixIntent = requireMixIntent(['warm', 'punchy']);

        const { runId: probeRunId } = createRun(prompt);
        const unfiltered = prepareVibeRunSchedule({
            prompt,
            context,
            brief,
            mixIntent,
            runId: probeRunId,
            priorReceipts: [],
            reading: { constraints: [], unsupported: [] },
        });
        const filtered = prepareVibeRunSchedule({
            prompt,
            context,
            brief,
            mixIntent,
            runId: probeRunId,
            priorReceipts: [],
            reading: LOW_END_UNTOUCHED_READING,
        });
        expect(unfiltered.status).toBe('prepared');
        expect(filtered.status).toBe('prepared');
        if (unfiltered.status !== 'prepared' || filtered.status !== 'prepared') {
            throw new TypeError('Expected both probe schedules to prepare');
        }
        const unfilteredCommands =
            BRIEF_COMMAND_COUNT + unfiltered.batches.reduce((sum, batch) => sum + batch.commandCount, 0);
        const filteredCommands =
            BRIEF_COMMAND_COUNT + filtered.batches.reduce((sum, batch) => sum + batch.commandCount, 0);
        expect(filteredCommands).toBeLessThan(unfilteredCommands);

        const { runId: tightRunId, revision } = createRun(prompt, { maxCommands: filteredCommands });
        const tightUnfiltered = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(tightRunId)!.budgets,
            mixIntent,
            runId: tightRunId,
            sourceRevision: revision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(tightRunId),
            priorReceipts: [],
            reading: { constraints: [], unsupported: [] },
        });
        expect(tightUnfiltered.status).toBe('unscheduled');
        if (tightUnfiltered.status !== 'unscheduled') {
            throw new TypeError('Expected tight unfiltered run to be unscheduled');
        }
        expect(tightUnfiltered.lines.join('\n')).toContain('maxCommands');

        const { runId: tightFilteredRunId, revision: filteredRevision } = createRun(prompt, {
            maxCommands: filteredCommands,
        });
        const tightFiltered = await planVibeRunSchedule({
            prompt,
            context,
            brief,
            budgets: agentRunLifecycle.get(tightFilteredRunId)!.budgets,
            mixIntent,
            runId: tightFilteredRunId,
            sourceRevision: filteredRevision,
            signal: new AbortController().signal,
            admit: agentWorkBudget.admitMeasurement(tightFilteredRunId),
            priorReceipts: [],
            reading: LOW_END_UNTOUCHED_READING,
        });
        expect(tightFiltered.status).toBe('scheduled');
        if (tightFiltered.status !== 'scheduled') {
            throw new TypeError('Expected tight filtered run to schedule');
        }
        expect(tightFiltered.schedule.totalCommands).toBe(filteredCommands);
    });
});
