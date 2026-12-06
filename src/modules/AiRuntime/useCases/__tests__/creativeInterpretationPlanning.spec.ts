import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { querySemanticProject } from '#/modules/Project/useCases';

import { type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { type ToolPlanningOutcome } from '../../transformers/strictToolPlanningParser';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { compilePlannedActionCommandBatch } from '../compilePlannedActionCommandBatch';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';
import { prepareCreativeInterpretationCatalog } from '../prepareCreativeInterpretationCatalog';

import { readCreativeInterpretationCatalog, selectCreativeInterpretationCall } from './highLevelIntentWorkflowFixture';
import { literalMetricIntakeTurn, readMetricPublication } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    querySemanticProject: vi.fn(),
}));

vi.mock('../llmOrchestration/inference', async (importOriginal) => {
    const original = await importOriginal<typeof import('../llmOrchestration/inference')>();
    return {
        ...original,
        generateToolPlanningOutcome: vi.fn(original.generateToolPlanningOutcome),
    };
});

// The compiler runs for real; the spy exists only to read the evidence it produced, which no result
// field exposes.
vi.mock('../compileArbitraryCommandList', async (importOriginal) => {
    const original = await importOriginal<typeof import('../compileArbitraryCommandList')>();
    return {
        ...original,
        compileArbitraryCommandList: vi.fn(original.compileArbitraryCommandList),
    };
});

const bassTrack: ProjectContextTrack = {
    id: 'track-bass',
    name: 'Bass',
    kind: 'audio',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    clipCount: 0,
    deviceCount: 0,
    clips: [],
    devices: [],
};

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [bassTrack],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

const REVISION = 'revision-creative-planning';
// A literal command carries no creative authority; separate sound intent exercises creative planning.
const LITERAL_PROMPT = 'set the Bass track gain to 0.5';
const PROMPT = 'set the Bass track gain to 0.5 and make it sound warmer';

const catalog = prepareCreativeInterpretationCatalog({ prompt: PROMPT, context, projectRevision: REVISION });

const queryTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [{ id: 'query-1', name: 'project.query', arguments: { type: 'project-summary' } }],
};

const searchTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [{ id: 'search-1', name: 'agent.command-index.search', arguments: { intent: 'set a track gain' } }],
};

const discoverTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'discover-1',
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: ['setTrackGain'] },
        },
    ],
};

const interpretationTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'interpretation-1',
            name: 'selectCreativeInterpretation',
            arguments: {
                catalogId: catalog.catalogId,
                modeId: 'edit',
                targetCandidateIds: ['target-1'],
                editDimensionCandidateIds: ['dimension-processing'],
                constraintCandidateIds: [],
                creationSlotIds: [],
                uncertainty: 'none',
            },
        },
    ],
};

const differentInterpretationTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'interpretation-2',
            name: 'selectCreativeInterpretation',
            arguments: {
                catalogId: catalog.catalogId,
                modeId: 'edit',
                targetCandidateIds: ['target-1'],
                editDimensionCandidateIds: ['dimension-arrangement'],
                constraintCandidateIds: [],
                creationSlotIds: [],
                uncertainty: 'none',
            },
        },
    ],
};

const gainCommands = [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.5 } }];

const batchPlan = {
    semantic: { classification: 'simple' as const, uncertainty: [] },
    objective: 'Execute the grounded command batch.',
    constraints: [],
    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
    capabilityIds: ['setTrackGain'],
    assetIds: [],
    alternatives: [],
    validationStrategy: ['Validate the grounded command batch.'],
    stoppingConditions: ['Stop if application validation fails.'],
};

const proposeTurn = (extraArguments: Record<string, unknown> = {}) => ({
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'propose-1',
            name: 'command.batch.propose',
            arguments: {
                commands: gainCommands,
                plan: batchPlan,
                ...extraArguments,
            },
        },
    ],
});

const listProposeTurn = (input: {
    itemArguments: Record<string, unknown>;
    trackName?: string;
    objective?: string;
}) => ({
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'propose-list-1',
            name: 'command.batch.propose',
            arguments: {
                plan: { ...batchPlan, objective: input.objective ?? batchPlan.objective },
                list: {
                    schemaVersion: 1,
                    items: [
                        {
                            id: 'gain-1',
                            name: 'setTrackGain',
                            arguments: input.itemArguments,
                            selector: {
                                targetArgument: 'trackId',
                                entity: 'track',
                                where: { name: input.trackName ?? 'Bass' },
                                quantity: { unit: 'targets', exactly: 1 },
                            },
                        },
                    ],
                },
            },
        },
    ],
});

const guitarTrack: ProjectContextTrack = {
    id: 'track-guitar',
    name: 'Guitar',
    kind: 'audio',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    frozen: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    clipCount: 0,
    deviceCount: 0,
    clips: [],
    devices: [],
};

/** A request that describes a sound and names nothing, against a project with a selected track. */
const RADIO_PROMPT = 'make it sound like a radio';

const radioContext: ProjectContext = {
    ...context,
    availableDeviceTypes: [
        { id: 'radio-filter', name: 'Radio Filter' },
        { id: 'compressor', name: 'Compressor' },
    ],
    tracks: [guitarTrack, bassTrack],
    selectedTrackId: 'track-guitar',
};

const radioCatalog = prepareCreativeInterpretationCatalog({
    prompt: RADIO_PROMPT,
    context: radioContext,
    projectRevision: REVISION,
});

const radioDiscoverTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'discover-radio-1',
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: ['addDevice'] },
        },
    ],
};

const radioInterpretationTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'interpretation-radio-1',
            name: 'selectCreativeInterpretation',
            arguments: {
                catalogId: radioCatalog.catalogId,
                modeId: 'edit',
                targetCandidateIds: ['target-1'],
                editDimensionCandidateIds: ['dimension-processing'],
                constraintCandidateIds: [],
                creationSlotIds: [
                    radioCatalog.creationSlots.find((slot) => slot.objectType === 'device')?.candidateId ?? '',
                ],
                uncertainty: 'none',
            },
        },
    ],
};

const radioProposeTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'propose-radio-1',
            name: 'command.batch.propose',
            arguments: {
                plan: { ...batchPlan, capabilityIds: ['addDevice'], objective: 'Shape the selected track.' },
                list: {
                    schemaVersion: 1,
                    items: [
                        {
                            id: 'device-1',
                            name: 'addDevice',
                            arguments: { deviceType: 'radio-filter' },
                            selector: {
                                targetArgument: 'trackId',
                                entity: 'track',
                                where: { name: 'Guitar' },
                                quantity: { unit: 'targets', exactly: 1 },
                            },
                        },
                    ],
                },
            },
        },
    ],
};

/**
 * A request that describes a sound and carries no anaphora, so nothing in it can point at the device
 * the batch creates: only the admitted authority can reach that device.
 */
const WARMTH_PROMPT = 'make the sound warmer and more distant';

const shaperContext: ProjectContext = {
    ...radioContext,
    availableDeviceTypes: [
        ...(radioContext.availableDeviceTypes ?? []),
        {
            id: 'tone-shaper',
            name: 'Tone Shaper',
            parameters: [
                {
                    id: 'cutoff',
                    name: 'Cutoff',
                    type: 'float',
                    value: 8000,
                    minValue: 20,
                    maxValue: 20_000,
                    unit: 'Hz',
                },
            ],
        },
    ],
};

const shaperCatalog = prepareCreativeInterpretationCatalog({
    prompt: WARMTH_PROMPT,
    context: shaperContext,
    projectRevision: REVISION,
});

const shaperDiscoverTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'discover-shaper-1',
            name: 'agent.catalog.discover',
            arguments: { category: 'command', names: ['addDevice', 'setDeviceParameter'] },
        },
    ],
};

const shaperInterpretationTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'interpretation-shaper-1',
            name: 'selectCreativeInterpretation',
            arguments: {
                catalogId: shaperCatalog.catalogId,
                modeId: 'edit',
                targetCandidateIds: ['target-1'],
                editDimensionCandidateIds: ['dimension-processing'],
                constraintCandidateIds: [],
                creationSlotIds: [
                    shaperCatalog.creationSlots.find((slot) => slot.objectType === 'device')?.candidateId ?? '',
                ],
                uncertainty: 'none',
            },
        },
    ],
};

/**
 * The direct command form, because a bound creation takes no bulk selector while the semantic list
 * form reaches an existing track only through one, so no list item can both bind the created device
 * and place it on the selected track.
 */
const shaperProposeTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'propose-shaper-1',
            name: 'command.batch.propose',
            arguments: {
                plan: {
                    ...batchPlan,
                    capabilityIds: ['addDevice', 'setDeviceParameter'],
                    objective: 'Shape the selected track.',
                },
                commands: [
                    {
                        name: 'addDevice',
                        arguments: { trackId: 'track-guitar', deviceType: 'tone-shaper', binding: 'shaper' },
                    },
                    { name: 'setDeviceParameter', arguments: { deviceId: '$shaper', paramId: 'cutoff', value: 2200 } },
                ],
            },
        },
    ],
};

/**
 * Same shape as `shaperProposeTurn`, but the parameter targets the created device by its batch-local
 * `$` reference and names an id `tone-shaper` never published, so membership must still be checked.
 */
const shaperUnpublishedParameterProposeTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        {
            id: 'propose-shaper-unpublished-1',
            name: 'command.batch.propose',
            arguments: {
                plan: {
                    ...batchPlan,
                    capabilityIds: ['addDevice', 'setDeviceParameter'],
                    objective: 'Shape the selected track.',
                },
                commands: [
                    {
                        name: 'addDevice',
                        arguments: { trackId: 'track-guitar', deviceType: 'tone-shaper', binding: 'shaper' },
                    },
                    {
                        name: 'setDeviceParameter',
                        arguments: { deviceId: '$shaper', paramId: 'resonance', value: 5000 },
                    },
                ],
            },
        },
    ],
};

/** Two proposals in one turn is a loop-level refusal, reached after the interpretation was admitted. */
const doubleProposeTurn = {
    status: 'complete' as const,
    proposal: null,
    toolCalls: [
        { id: 'propose-a', name: 'command.batch.propose', arguments: { commands: gainCommands, plan: batchPlan } },
        { id: 'propose-b', name: 'command.batch.propose', arguments: { commands: gainCommands, plan: batchPlan } },
    ],
};

function readCompilation() {
    const compilations = vi.mocked(compileArbitraryCommandList).mock.results;
    expect(compilations).toHaveLength(1);
    const compilation = compilations[0];
    return compilation?.type === 'return' ? compilation.value : undefined;
}

function scriptTurns(turns: ReadonlyArray<Extract<ToolPlanningOutcome, { status: 'complete' }>>) {
    const mocked = vi.mocked(generateToolPlanningOutcome);
    const interpretation = turns.find((turn) =>
        turn.toolCalls.some(
            (call) =>
                typeof call === 'object' &&
                call !== null &&
                'name' in call &&
                call.name === 'selectCreativeInterpretation'
        )
    );
    if (interpretation !== undefined) {
        mocked.mockImplementationOnce(async (_system, message, schemas) => {
            const isRadio = interpretation === radioInterpretationTurn;
            const isShaper = interpretation === shaperInterpretationTurn;
            const base = selectCreativeInterpretationCall({
                catalog: readCreativeInterpretationCatalog(message, schemas),
                modeId: 'edit',
                targetObjectIds: [isRadio || isShaper ? 'track-guitar' : 'track-bass'],
                dimensions: [interpretation === differentInterpretationTurn ? 'arrangement' : 'processing'],
                creationSlotObjectTypes: isRadio || isShaper ? ['device'] : [],
            });
            const schema = schemas.find(
                (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                    candidate.function.name === base.name
            );
            if (schema === undefined) {
                throw new TypeError('Expected the published joint intake schema');
            }
            const objective = readMetricPublication(schema).find((candidate) => candidate.kind === 'unsupported');
            if (objective === undefined) {
                throw new TypeError('Expected the published unsupported objective');
            }
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        ...base,
                        id: 'interpretation-1',
                        arguments: {
                            ...base.arguments,
                            answer: null,
                            metricIntent: {
                                kind: 'perceptual',
                                uncertainty: 'none',
                                objectives: [
                                    {
                                        objectiveId: objective.id,
                                        scopeCandidateId: null,
                                        referenceScopeCandidateId: null,
                                        rangeCandidateId: null,
                                    },
                                ],
                            },
                        },
                    },
                ],
            };
        });
    } else if (!turns.includes(radioDiscoverTurn)) {
        mocked.mockImplementationOnce(async (_system, message, schemas) => ({
            status: 'complete',
            proposal: null,
            toolCalls: literalMetricIntakeTurn(message, schemas).map((call) => ({ ...call, id: 'literal-intake' })),
        }));
    }
    for (const turn of turns) {
        if (turn !== interpretation) {
            mocked.mockResolvedValueOnce(turn);
        }
    }
}

/** The bounded correction re-runs the same request carrying the authority the first attempt minted. */
function correctionRun(creativeAuthority: CreativeRequestAuthority | null) {
    return parsePromptToActions({
        prompt: PROMPT,
        context,
        projectRevision: REVISION,
        correction: { creativeAuthority },
    });
}

describe('creative interpretation in provider planning', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        vi.mocked(generateToolPlanningOutcome).mockReset();
        vi.mocked(querySemanticProject).mockReturnValue({
            schema: 'sourdaw.semantic-project-query',
            schemaVersion: 1,
            projectId: 'project-1',
            projectSchemaVersion: 1,
            revision: { documentIdentityEpoch: 1, mutationEpoch: 2, documents: [] },
            revisionToken: REVISION,
            queryType: 'project-summary',
            page: { offset: 0, limit: 20, total: 1 },
            items: [{ id: 'track-bass', kind: 'track', name: 'Bass' }],
            nextCursor: null,
            warnings: [],
        });
    });

    it('carries an admitted interpretation through to the batch the same run proposes', async () => {
        scriptTurns([queryTurn, searchTurn, discoverTurn, interpretationTurn, proposeTurn()]);

        const result = await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION });

        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(5);
        expect(result.rejectionReason).toBeUndefined();
        expect(result.creativeAuthority?.mode).toBe('edit');
        expect(result.creativeAuthority?.catalogId).toBe(catalog.catalogId);
        expect(result.creativeAuthority?.targets).toEqual([
            {
                provenance: 'explicit-reference',
                objectType: 'track',
                objectIds: ['track-bass'],
                parentTrackId: null,
            },
        ]);
        expect(result.actions).toMatchObject([{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.5 } }]);
        // The perceptual plan is visible, but the unsupported objective cannot authorize Confirm.
        registerHandlerMap(getArrangementHandlers());
        try {
            const compiled = compilePlannedActionCommandBatch({
                actions: result.actions,
                actionCommandGraph: result.actionCommandGraph,
                actionLabels: result.actions.map((action) => action.type),
                autoCommit: false,
                context,
                group: { groupId: 'creative-bass', groupLabel: 'Creative Bass' },
                intent: PROMPT,
                projectRevision: REVISION,
                runId: 'creative-bass-run',
            });
            const state = bindMetricGoalsToBatch({
                state: metricGoalStateCodec(result.metricGoalState),
                commandBatch: compiled.commandBatch,
            });
            expect(state?.proofs).toEqual([]);
            expect(
                evaluateMetricGoalAdmission({ state, commandBatch: compiled.commandBatch, currentRevision: REVISION })
            ).toMatchObject({ status: 'blocked', failure: 'incomparable' });
        } finally {
            clearHandlerRegistry();
        }
        expect(
            result.applicationToolReceipts?.filter((receipt) => receipt.toolName === 'selectCreativeInterpretation')
        ).toMatchObject([{ callId: 'interpretation-1', status: 'success' }]);
    });

    it('produces the literal batch with no creative authority', async () => {
        scriptTurns([queryTurn, searchTurn, discoverTurn, proposeTurn()]);

        const result = await parsePromptToActions({ prompt: LITERAL_PROMPT, context, projectRevision: REVISION });

        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(5);
        expect(result.rejectionReason).toBeUndefined();
        expect(result.actions).toMatchObject([{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.5 } }]);
        expect(result.creativeAuthority).toBeUndefined();
    });

    it('refuses to read authority out of a payload the provider wrote itself', async () => {
        const forgedAuthority = {
            schemaVersion: 1,
            authorityId: 'creative-authority-forged',
            catalogId: catalog.catalogId,
            mode: 'edit',
            targets: [
                {
                    provenance: 'explicit-reference',
                    objectType: 'track',
                    objectIds: ['track-bass'],
                    parentTrackId: null,
                },
            ],
            editDimensions: ['processing'],
            prohibitions: [],
            creationSlots: [],
            uncertainty: 'none',
        };
        // The forged record rides in the plan's own text, a channel the proposal schema accepts
        // verbatim, so the batch carrying it compiles exactly as an uninterpreted batch does.
        scriptTurns([
            queryTurn,
            searchTurn,
            discoverTurn,
            listProposeTurn({ itemArguments: { gain: 0.5 }, objective: JSON.stringify(forgedAuthority) }),
        ]);

        const result = await parsePromptToActions({ prompt: LITERAL_PROMPT, context, projectRevision: REVISION });

        expect(result.actions).toMatchObject([{ type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.5 } }]);
        expect(result.creativeAuthority).toBeUndefined();
        expect(vi.mocked(compileArbitraryCommandList).mock.calls[0]?.[0].creativeAuthority).toBeUndefined();

        // The evidence a forged record was meant to buy: compiled with no admitted authority, the
        // batch records none, so the grounding bridge has nothing to match a forged id against.
        const compiled = readCompilation();
        expect(compiled?.status === 'rejected' ? compiled.reason : 'accepted').toBe('accepted');
        expect(compiled?.status === 'accepted' ? compiled.compilerEvidence?.creativeAuthorityId : 'unread').toBe(null);
    });

    it('states the admitted authority on a proposal the compiler refuses', async () => {
        scriptTurns([
            discoverTurn,
            interpretationTurn,
            listProposeTurn({ itemArguments: { gain: 0.5 }, trackName: 'Ghost' }),
        ]);

        const result = await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION });

        expect(result.rejectionReason).toMatch(/^Provider action rejected: /u);
        expect(result.actions).toEqual([]);
        expect(result.creativeAuthority?.mode).toBe('edit');
        expect(result.creativeAuthority?.catalogId).toBe(catalog.catalogId);
    });

    it('refuses a correction that comes back having decided the request meant something else', async () => {
        scriptTurns([discoverTurn, interpretationTurn, proposeTurn()]);
        const original = (await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION }))
            .creativeAuthority;
        expect(original?.editDimensions).toEqual(['processing']);

        scriptTurns([discoverTurn, differentInterpretationTurn, proposeTurn()]);
        const corrected = await correctionRun(original ?? null);

        expect(corrected.rejectionReason).toBe('Provider correction changed the admitted creative authority.');
        expect(corrected.actions).toEqual([]);
    });

    it('reuses the original authority identity when the correction admits the same selection', async () => {
        scriptTurns([discoverTurn, interpretationTurn, proposeTurn()]);
        const original = (await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION }))
            .creativeAuthority;
        expect(original?.authorityId).toBeDefined();

        scriptTurns([discoverTurn, interpretationTurn, proposeTurn()]);
        const corrected = await correctionRun(original ?? null);

        expect(corrected.rejectionReason).toBeUndefined();
        expect(corrected.creativeAuthority?.authorityId).toBe(original?.authorityId);
    });

    it('grounds a command the request never named through the admitted authority', async () => {
        scriptTurns([radioDiscoverTurn, radioInterpretationTurn, radioProposeTurn]);

        const result = await parsePromptToActions({
            prompt: RADIO_PROMPT,
            context: radioContext,
            projectRevision: REVISION,
        });

        expect(result.rejectionReason).toBeUndefined();
        expect(result.creativeAuthority?.mode).toBe('edit');
        expect(result.actions.length).toBeGreaterThanOrEqual(1);
        expect(result.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'track-guitar', deviceType: 'radio-filter' } },
        ]);
    });

    it('grounds a parameter on the device the same admitted batch creates', async () => {
        scriptTurns([shaperDiscoverTurn, shaperInterpretationTurn, shaperProposeTurn]);

        const result = await parsePromptToActions({
            prompt: WARMTH_PROMPT,
            context: shaperContext,
            projectRevision: REVISION,
        });

        expect(result.rejectionReason).toBeUndefined();
        expect(result.actions).toMatchObject([
            { type: 'addDevice', payload: { trackId: 'track-guitar', deviceType: 'tone-shaper' } },
            { type: 'setDeviceParameter', payload: { paramId: 'cutoff', value: 2200 } },
        ]);
    });

    it('refuses a parameter on the device the same admitted batch creates when the device never published it', async () => {
        scriptTurns([shaperDiscoverTurn, shaperInterpretationTurn, shaperUnpublishedParameterProposeTurn]);

        const result = await parsePromptToActions({
            prompt: WARMTH_PROMPT,
            context: shaperContext,
            projectRevision: REVISION,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejectionReason).toBe(
            'Provider action rejected: setDeviceParameter: Target paramId is not grounded in the user request'
        );
    });

    it('refuses the same batch when the run never admitted an interpretation', async () => {
        scriptTurns([radioDiscoverTurn, radioProposeTurn]);

        const result = await parsePromptToActions({
            prompt: RADIO_PROMPT,
            context: radioContext,
            projectRevision: REVISION,
        });

        expect(result.actions).toEqual([]);
        expect(result.rejectionReason).toBeDefined();
        expect(result.creativeAuthority).toBeUndefined();
    });

    it('reports the reused authority on a correction run the loop itself refuses', async () => {
        scriptTurns([discoverTurn, interpretationTurn, proposeTurn()]);
        const original = (await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION }))
            .creativeAuthority;
        expect(original?.authorityId).toBeDefined();

        scriptTurns([discoverTurn, interpretationTurn, doubleProposeTurn]);
        const corrected = await correctionRun(original ?? null);

        expect(corrected.rejectionReason).toMatch(/^Provider planning rejected: /u);
        expect(corrected.creativeAuthority?.authorityId).toBe(original?.authorityId);
    });

    it('leaves a deterministic request on its fast path with no interpretation at all', async () => {
        const result = await parsePromptToActions({
            prompt: 'create 2 audio tracks named "Lead Vocals", "Backing Vocals"',
            context,
            projectRevision: REVISION,
        });

        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        expect(result.creativeAuthority).toBeUndefined();
        expect(result.actions.length).toBeGreaterThan(0);
    });

    it('publishes exactly one interpretation schema bound to this request catalog', async () => {
        scriptTurns([queryTurn, searchTurn, discoverTurn, interpretationTurn, proposeTurn()]);

        await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION });

        const schemas: readonly ToolSchema[] = vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[2] ?? [];
        const interpretationSchemas = schemas.filter(
            (schema) => schema.function.name === 'selectCreativeInterpretation'
        );
        expect(interpretationSchemas).toHaveLength(1);
        const catalogIdProperty = interpretationSchemas[0]?.function.parameters.properties.catalogId as
            { const: string } | undefined;
        expect(catalogIdProperty?.const).toBe(catalog.catalogId);
    });
});
