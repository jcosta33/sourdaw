import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { querySemanticProject } from '#/modules/Project/useCases';

import { type HostedProviderTurn } from '../../models/HostedTurnHistory';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import {
    AUTO_TOOL_CHOICE,
    type HostedToolChoiceDirective,
} from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import {
    type ApplicationOwnedToolLoopInterpretationAdmission,
    runApplicationOwnedToolLoop,
} from '../applicationOwnedToolLoop';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

import { readCreativeInterpretationCatalog, selectCreativeInterpretationCall } from './highLevelIntentWorkflowFixture';
import { readMetricPublication } from './metricGoalWorkflowFixture';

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

const REVISION = 'revision-single-call-intake';
const CATALOG_ID = 'catalog-single-call';
const PROMPT = 'set the Bass track gain to 0.5 and make it sound warmer';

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

const admittedMetricIntake: ApplicationOwnedToolLoopInterpretationAdmission = {
    status: 'admitted',
    providerProjection: { kind: 'metric-intent', catalogId: CATALOG_ID },
    receipt: {
        data: { kind: 'metric-intent', catalogId: CATALOG_ID, intentKind: 'literal', goals: [] },
        summary: 'Admitted whole-request intake.',
    },
};

const interpretationCall = (id = 'intake-1') => ({
    id,
    name: 'selectCreativeInterpretation',
    arguments: { catalogId: CATALOG_ID },
});

const validProposalCall = (id: string) => ({
    id,
    name: 'command.batch.propose',
    arguments: {
        commands: [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.5 } }],
        plan: {
            semantic: { classification: 'simple' as const, uncertainty: [] },
            objective: 'Execute the grounded command batch.',
            constraints: [],
            scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
            capabilityIds: ['setTrackGain'],
            assetIds: [],
            alternatives: [],
            validationStrategy: ['Validate the grounded command batch.'],
            stoppingConditions: ['Stop if application validation fails.'],
        },
    },
});

const providerTurn = (turnId: string): HostedProviderTurn => ({
    provider: 'anthropic',
    assistantItems: [{ type: 'tool_use', id: turnId }],
});

describe('single-call whole-request intake directive and recovery', () => {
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

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('requests single-call auto while intake is pending and restores parallel auto once admitted', async () => {
        const directives: HostedToolChoiceDirective[] = [];
        const admit = vi.fn(() => admittedMetricIntake);

        const result = await runApplicationOwnedToolLoop({
            loopId: 'loop-single-call-directives',
            requireWholeRequestIntake: true,
            terminalToolNames: new Set(['command.batch.propose']),
            interpretation: { toolName: 'selectCreativeInterpretation', admit },
            requestTurn: async ({ turn, directive }) => {
                directives.push(directive);
                if (turn === 1) {
                    return {
                        status: 'complete',
                        providerTurn: providerTurn('t1'),
                        toolCalls: [
                            interpretationCall('intake-mixed'),
                            { id: 'search-mixed', name: 'agent.command-index.search', arguments: { intent: 'warm' } },
                        ],
                    };
                }
                if (turn === 2) {
                    return {
                        status: 'complete',
                        toolCalls: [
                            { id: 'query-only', name: 'project.query', arguments: { type: 'project-summary' } },
                        ],
                    };
                }
                if (turn === 3) {
                    return {
                        status: 'complete',
                        toolCalls: [interpretationCall('intake-solo')],
                    };
                }
                if (turn === 4) {
                    return {
                        status: 'complete',
                        toolCalls: [
                            {
                                id: 'discover-final',
                                name: 'agent.catalog.discover',
                                arguments: { category: 'command', names: ['setTrackGain'] },
                            },
                        ],
                    };
                }
                return {
                    status: 'complete',
                    toolCalls: [validProposalCall('proposal-final')],
                };
            },
        });

        expect(result.status).toBe('complete');
        expect(directives).toEqual([
            { mode: 'auto', parallelToolCalls: false },
            { mode: 'auto', parallelToolCalls: false },
            { mode: 'auto', parallelToolCalls: false },
            AUTO_TOOL_CHOICE,
            { mode: 'required', toolNames: ['command.batch.propose'] },
        ]);
        expect(admit).toHaveBeenCalledTimes(1);
    });

    it.each([
        {
            label: 'search',
            secondCall: { id: 'search-1', name: 'agent.command-index.search', arguments: { intent: 'gain' } },
        },
        {
            label: 'proposal',
            secondCall: { id: 'proposal-1', name: 'command.batch.propose', arguments: { commands: [] } },
        },
    ])('recovers a mixed first turn with selectCreativeInterpretation and $label', async ({ secondCall }) => {
        const admit = vi.fn(() => admittedMetricIntake);
        const turn2Snapshots: Array<{ receiptContext: string; history: unknown[] }> = [];

        const result = await runApplicationOwnedToolLoop({
            loopId: `loop-recover-${secondCall.id}`,
            requireWholeRequestIntake: true,
            terminalToolNames: new Set(['command.batch.propose']),
            interpretation: { toolName: 'selectCreativeInterpretation', admit },
            requestTurn: async ({ turn, receiptContext, history }) => {
                if (turn === 1) {
                    return {
                        status: 'complete',
                        providerTurn: providerTurn('t1'),
                        toolCalls: [interpretationCall('intake-1'), secondCall],
                    };
                }
                if (turn === 2) {
                    turn2Snapshots.push({ receiptContext, history: [...history] });
                    expect(admit).not.toHaveBeenCalled();
                    return {
                        status: 'complete',
                        toolCalls: [interpretationCall('intake-2')],
                    };
                }
                if (turn === 3) {
                    return {
                        status: 'complete',
                        toolCalls: [
                            {
                                id: 'discover-final',
                                name: 'agent.catalog.discover',
                                arguments: { category: 'command', names: ['setTrackGain'] },
                            },
                        ],
                    };
                }
                return {
                    status: 'complete',
                    toolCalls: [validProposalCall('proposal-final')],
                };
            },
        });

        expect(result.status).toBe('complete');
        expect(result.turns).toBe(4);
        expect(admit).toHaveBeenCalledTimes(1);
        expect(turn2Snapshots).toHaveLength(1);
        const parsedContext = JSON.parse(turn2Snapshots[0]!.receiptContext.split('\n').at(-1)!) as {
            receipts: Array<{
                callId: string;
                toolName: string;
                status: string;
                error: { code: string; retryable: boolean; safeMessage: string } | null;
            }>;
        };
        expect(parsedContext.receipts).toHaveLength(2);
        for (const [index, expected] of [
            { callId: 'intake-1', toolName: 'selectCreativeInterpretation' },
            { callId: secondCall.id, toolName: secondCall.name },
        ].entries()) {
            expect(parsedContext.receipts[index]).toMatchObject({
                callId: expected.callId,
                toolName: expected.toolName,
                status: 'failure',
                error: { code: 'single-call-intake-required', retryable: true },
            });
        }
        const firstHistory = turn2Snapshots[0]!.history[0] as {
            turn: number;
            receipts: Array<{ callId: string; error: { code: string; retryable: boolean } | null }>;
        };
        expect(firstHistory.turn).toBe(1);
        expect(firstHistory.receipts.map((receipt) => receipt.error?.code)).toEqual([
            'single-call-intake-required',
            'single-call-intake-required',
        ]);
        expect(result.receipts.filter((receipt) => receipt.error?.code === 'single-call-intake-required')).toHaveLength(
            2
        );
    });

    it('keeps the final turn guarded by toolChoiceRefusal and does not retry when maxTurns is 1', async () => {
        const admit = vi.fn(() => admittedMetricIntake);
        const requestTurn = vi.fn(async ({ directive }: { directive: HostedToolChoiceDirective }) => {
            expect(directive).toEqual({ mode: 'required', toolNames: ['command.batch.propose'] });
            return { status: 'complete' as const, toolCalls: [] };
        });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'loop-final-turn-not-skipped',
            requireWholeRequestIntake: true,
            limits: { maxTurns: 1 },
            terminalToolNames: new Set(['command.batch.propose']),
            interpretation: { toolName: 'selectCreativeInterpretation', admit },
            requestTurn,
        });

        expect(requestTurn).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
            status: 'rejected',
            turns: 1,
            reason: 'Provider returned no tool call on the final application tool-loop turn.',
        });
    });

    it('rejects cleanly when single-call intake refusal receipts overflow the turn receipt byte budget', async () => {
        const admit = vi.fn(() => admittedMetricIntake);

        const result = await runApplicationOwnedToolLoop({
            loopId: 'loop-refusal-budget-overflow',
            requireWholeRequestIntake: true,
            limits: { maxReceiptBytesPerTurn: 120 },
            terminalToolNames: new Set(['command.batch.propose']),
            interpretation: { toolName: 'selectCreativeInterpretation', admit },
            requestTurn: async () => ({
                status: 'complete',
                toolCalls: [
                    interpretationCall('intake-1'),
                    { id: 'search-1', name: 'agent.command-index.search', arguments: { intent: 'gain' } },
                ],
            }),
        });

        expect(admit).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            status: 'rejected',
            turns: 1,
            reason: 'Application tool receipts exceeded the bounded context budget.',
        });
        expect(result.receipts).toHaveLength(2);
        expect(result.receipts.every((receipt) => receipt.error?.code === 'single-call-intake-required')).toBe(true);
    });

    it.each([
        {
            label: 'search',
            extraCall: { id: 'search-mixed', name: 'agent.command-index.search', arguments: { intent: 'set gain' } },
        },
        {
            label: 'proposal',
            extraCall: {
                id: 'propose-mixed',
                name: 'command.batch.propose',
                arguments: { commands: [] },
            },
        },
    ])(
        'wires single-call directive through parsePromptToActions and recovers mixed turn 1 with $label',
        async ({ extraCall }) => {
            const directives: unknown[] = [];
            const mocked = vi.mocked(generateToolPlanningOutcome);
            let turnIndex = 0;

            mocked.mockImplementation(
                async (_system, message, schemas, _signal, _prompt, _onRes, _stream, _onAtt, directive) => {
                    turnIndex += 1;
                    directives.push(directive);
                    if (turnIndex === 1 || turnIndex === 2) {
                        const base = selectCreativeInterpretationCall({
                            catalog: readCreativeInterpretationCatalog(message, schemas),
                            modeId: 'edit',
                            targetObjectIds: ['track-bass'],
                            dimensions: ['processing'],
                            creationSlotObjectTypes: [],
                        });
                        const schema = schemas.find((candidate) => candidate.function.name === base.name);
                        if (schema === undefined) {
                            throw new TypeError('Expected published joint intake schema');
                        }
                        const objective = readMetricPublication(schema).find(
                            (candidate) => candidate.kind === 'unsupported'
                        );
                        if (objective === undefined) {
                            throw new TypeError('Expected published unsupported objective');
                        }
                        const intakeCall = {
                            ...base,
                            id: `interpretation-${String(turnIndex)}`,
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
                        };
                        return {
                            status: 'complete',
                            proposal: null,
                            toolCalls: turnIndex === 1 ? [intakeCall, extraCall] : [intakeCall],
                        };
                    }
                    if (turnIndex === 3) {
                        return {
                            status: 'complete',
                            proposal: null,
                            toolCalls: [
                                { id: 'query-ok', name: 'project.query', arguments: { type: 'project-summary' } },
                                {
                                    id: 'search-ok',
                                    name: 'agent.command-index.search',
                                    arguments: { intent: 'set a track gain' },
                                },
                                {
                                    id: 'discover-ok',
                                    name: 'agent.catalog.discover',
                                    arguments: { category: 'command', names: ['setTrackGain'] },
                                },
                            ],
                        };
                    }
                    return {
                        status: 'complete',
                        proposal: null,
                        toolCalls: [
                            {
                                id: 'propose-ok',
                                name: 'command.batch.propose',
                                arguments: {
                                    commands: [
                                        { name: 'setTrackGain', arguments: { trackId: 'track-bass', gain: 0.5 } },
                                    ],
                                    plan: {
                                        semantic: { classification: 'simple' as const, uncertainty: [] },
                                        objective: 'Execute the grounded command batch.',
                                        constraints: [],
                                        scope: {
                                            targetIds: [],
                                            targetRanges: [],
                                            protectedTargetIds: [],
                                            protectedRanges: [],
                                        },
                                        capabilityIds: ['setTrackGain'],
                                        assetIds: [],
                                        alternatives: [],
                                        validationStrategy: ['Validate the grounded command batch.'],
                                        stoppingConditions: ['Stop if application validation fails.'],
                                    },
                                },
                            },
                        ],
                    };
                }
            );

            const result = await parsePromptToActions({ prompt: PROMPT, context, projectRevision: REVISION });

            expect(directives[0]).toEqual({ mode: 'auto', parallelToolCalls: false });
            expect(directives[1]).toEqual({ mode: 'auto', parallelToolCalls: false });
            expect(directives[2]).toEqual(AUTO_TOOL_CHOICE);
            expect(result.rejectionReason).toBeUndefined();
            expect(result.actions).toMatchObject([
                { type: 'setTrackGain', payload: { trackId: 'track-bass', gain: 0.5 } },
            ]);
            expect(
                result.applicationToolReceipts?.filter(
                    (receipt) => receipt.error?.code === 'single-call-intake-required'
                )
            ).toHaveLength(2);
        }
    );
});
