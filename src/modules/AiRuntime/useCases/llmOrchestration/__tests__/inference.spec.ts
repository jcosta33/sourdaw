import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { clipSelectionStore, defaultTrackState } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { getExecutableAppActionToolSchemas } from '#/modules/Command/useCases';
import { captureProjectRevision, createCrdtProject } from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { projectPianoRollTakeNotes, setMidiStoreState, setPianoRollSelection } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { captureMusicalContentBinding } from '#/modules/Project/useCases';

import { HostedAiHttpStatusError } from '../../../errors/HostedAiHttpStatusError';
import { LocalModelDownloadRequiredError } from '../../../errors/LocalModelDownloadRequiredError';
import { isModelProviderFailureError } from '../../../errors/ModelProviderFailureError';
import { ToolPlanningRejectedError } from '../../../errors/ToolPlanningRejectedError';
import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../../models/AgentResourceLimits';
import { CREATIVE_INTERPRETATION_TOOL_NAME } from '../../../models/CreativeInterpretation';
import { TOOL_PLAN_MAX_OUTPUT_TOKENS } from '../../../models/HostedToolPlanLimits';
import { type HostedTurnHistory } from '../../../models/HostedTurnHistory';
import { LOCAL_PLANNING_TEMPLATE_OVERHEAD_TOKENS } from '../../../models/LocalPlanningBudget';
import { DEFAULT_WEBLLM_MODEL_ID } from '../../../models/ModelInfo';
import { type ModelProviderResult } from '../../../models/ModelProviderProtocol';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { WORKFLOW_ACTION_TOOL_NAMES } from '../../../models/WorkflowCapability';
import { generateOpenAiCompatibleToolCalls } from '../../../repositories/cloudLlm/cloudInference/generateOpenAiCompatibleToolCalls';
import {
    AUTO_TOOL_CHOICE,
    type HostedToolChoiceDirective,
} from '../../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import { projectOpenAiStrictToolSchema } from '../../../repositories/cloudLlm/cloudInference/projectOpenAiStrictToolSchema';
import { cloudSession, type OpenAiCompatibleCloudRuntime } from '../../../repositories/cloudLlm/cloudSession';
import { getActiveModelId } from '../../../repositories/webLlm/getActiveModelId';
import { getWebLlmContextWindowSize } from '../../../repositories/webLlm/getWebLlmContextWindowSize';
import { agentReferenceStore } from '../../../stores/agentReferenceStore';
import { agentResourceLimitsStore } from '../../../stores/agentResourceLimitsStore';
import { aiBackendPreferenceStore } from '../../../stores/aiBackendPreferenceStore';
import { answeringStatus } from '../../../stores/answeringStatus';
import { estimateConservativePromptTokens } from '../../../transformers/estimateConservativePromptTokens';
import { serializeWebLlmToolPlanningPrompt } from '../../../transformers/serializeWebLlmToolPlanningPrompt';
import { nonAcousticMetricIntakeTurn } from '../../__tests__/metricGoalWorkflowFixture';
import { agentRunLifecycle } from '../../agentRunLifecycle';
import {
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_MEASURE_TOOL_NAME,
    BRIEF_COMPILE_TOOL_NAME,
    getAgentToolCatalogSchemas,
    MANDATORY_PLANNING_TOOL_NAMES,
    PROJECT_DISCOVERY_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
    RECIPE_EXPANSION_TOOL_NAME,
} from '../../agentToolCatalog';
import { ApplicationOwnedToolLoopRequestError, runApplicationOwnedToolLoop } from '../../applicationOwnedToolLoop';
import { buildAgentContext } from '../../buildAgentContext';
import { configureAgentResourceLimits } from '../../configureAgentResourceLimits';
import { createPlanningInterpretationToolSchema } from '../../createPlanningInterpretationToolSchema';
import { describeNoAiBackendRemedy } from '../../describeNoAiBackendRemedy';
import { getPlanningProviderToolSchemas } from '../../getPlanningProviderToolSchemas';
import { getProjectContext } from '../../getProjectContext';
import { getProviderRouteView } from '../../getProviderRouteView';
import { parseAnalysisMeasureArguments } from '../../parseAnalysisMeasureArguments';
import { getPlanningProviderSchemaContract } from '../../planningProviderSchema';
import { prepareAnswerInterpretationCatalog } from '../../prepareAnswerInterpretationCatalog';
import { prepareCreativeInterpretationCatalog } from '../../prepareCreativeInterpretationCatalog';
import { recordAgentProviderUsage } from '../../recordAgentProviderUsage';
import { generateToolPlanningOutcome, WEBLLM_TOOL_BUDGET, type ProviderAttemptAdmission } from '../inference';

registerDeviceEnginePorts();

const mocks = vi.hoisted(() => ({
    backendChain: { value: [] as ('cloud' | 'webllm')[] },
    /** Resolve the chain through the real route resolution instead of `backendChain`. */
    routedBackendChain: { value: false },
    failRemoteDisclosure: { value: false },
    generateCloudToolCalls: vi.fn(),
    generateWebLlmToolCalls: vi.fn(),
    getCloudProviderInfo: vi.fn(),
    usesStrictCloudToolSchemas: vi.fn(),
    initWebLlmEngine: vi.fn(),
    isWebLlmLoaded: vi.fn(),
    llmStatus: { value: { state: 'idle' } },
    llmStatusSet: vi.fn<(status: { state: string }) => void>(),
    logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    providerStartFailure: { value: null as 'openai' | 'webllm' | null },
    /** How the next compiled request is spoiled before the attempt sends it, if at all. */
    spoiledRequest: { value: null as 'unavailable' | 'missing-user-message' | null },
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: mocks.logger }));

vi.mock('../backendResolution/getBackendChain', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../backendResolution/getBackendChain')>();
    return {
        getBackendChain: (requirements: Parameters<typeof actual.getBackendChain>[0]) =>
            mocks.routedBackendChain.value ? actual.getBackendChain(requirements) : mocks.backendChain.value,
    };
});

vi.mock('../../../repositories/cloudLlm/cloudInference/generateCloudToolCalls', () => ({
    generateCloudToolCalls: mocks.generateCloudToolCalls,
}));

vi.mock('../../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: mocks.getCloudProviderInfo,
}));

vi.mock('../../../repositories/cloudLlm/usesStrictCloudToolSchemas', () => ({
    usesStrictCloudToolSchemas: mocks.usesStrictCloudToolSchemas,
}));

vi.mock('../../../repositories/webLlm/initWebLlmEngine', () => ({
    initWebLlmEngine: mocks.initWebLlmEngine,
}));

vi.mock('../../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: mocks.isWebLlmLoaded,
}));

vi.mock('../../../repositories/webLlm/toolCalling', () => ({
    generateWebLlmToolCalls: mocks.generateWebLlmToolCalls,
}));

vi.mock('../../../stores/llmStatusStore', () => ({
    llmStatusStore: {
        get value() {
            return mocks.llmStatus.value;
        },
        set: mocks.llmStatusSet,
    },
}));

vi.mock('../../discloseRemoteTransmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../discloseRemoteTransmission')>();
    return {
        remoteTransmissionDisclosure: {
            ...actual.remoteTransmissionDisclosure,
            publish: (input: Parameters<typeof actual.remoteTransmissionDisclosure.publish>[0]) =>
                mocks.failRemoteDisclosure.value ? false : actual.remoteTransmissionDisclosure.publish(input),
        },
    };
});

vi.mock('../../modelProviderProtocol', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../modelProviderProtocol')>();
    return {
        createModelProviderProtocol: (input: Parameters<typeof actual.createModelProviderProtocol>[0]) => {
            const protocol = actual.createModelProviderProtocol(input);
            return {
                ...protocol,
                compileRequest: (request: Parameters<typeof protocol.compileRequest>[0]) => {
                    const compiled = protocol.compileRequest(request);
                    const spoiled = mocks.spoiledRequest.value;
                    mocks.spoiledRequest.value = null;
                    if (spoiled === 'unavailable') {
                        return {
                            status: 'unavailable' as const,
                            failure: {
                                code: 'tools-unavailable',
                                correlationId: request.correlationId,
                                safeMessage: 'The provider does not support tool calls.',
                                retryable: false,
                                partialOutputDisposition: 'none' as const,
                            },
                        };
                    }
                    if (spoiled === 'missing-user-message' && compiled.status === 'ready') {
                        const messages = compiled.request.messages.filter((message) => message.role !== 'user');
                        return { ...compiled, request: { ...compiled.request, messages } };
                    }
                    return compiled;
                },
                start: (request: Parameters<typeof protocol.start>[0]) => {
                    if (mocks.providerStartFailure.value === input.provider) {
                        mocks.providerStartFailure.value = null;
                        throw new Error('Provider session could not start.');
                    }
                    return protocol.start(request);
                },
            };
        },
    };
});

const toolSchemas: ToolSchema[] = [
    {
        type: 'function',
        function: {
            name: 'muteTrack',
            description: 'Mute one track.',
            parameters: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    muted: { type: 'boolean' },
                    trackId: { type: 'string' },
                },
                required: ['trackId', 'muted'],
            },
        },
    },
];

const compatibleRuntime: OpenAiCompatibleCloudRuntime = {
    provider: 'openai-compatible',
    authentication: 'none',
    session_id: null,
    model: 'compatible-model',
    base_url: 'http://localhost:1234/v1',
    strict_tool_schemas: false,
};

const supportedWebGpuReport = {
    capability: 'supported' as const,
    webGpu: { status: 'supported' as const },
    webGpuTier: 'not-measured' as const,
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: { status: 'not-measured' as const, reason: 'not-requested' as const },
    detectedAt: 0,
};

/** A published catalog in the shape production hands the schema builder. */
function jointInterpretationSchema(): ToolSchema {
    const context = getProjectContext();
    const prompt = 'Describe';
    const projectRevision = 'revision';
    return createPlanningInterpretationToolSchema({
        creative: prepareCreativeInterpretationCatalog({ prompt, context, projectRevision }),
        answer: prepareAnswerInterpretationCatalog({ prompt, context, projectRevision }),
        binding: buildAgentContext({ fixedPolicy: 'system', prompt, context, projectRevision }).planningBinding,
    });
}

function toolSchema(name: string, description?: string): ToolSchema {
    return {
        type: 'function',
        function: {
            name,
            description: description ?? `${name} tool.`,
            parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
        },
    };
}

describe('generateToolPlanningOutcome', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        agentRunLifecycle.clear();
        mocks.backendChain.value = [];
        mocks.routedBackendChain.value = false;
        mocks.failRemoteDisclosure.value = false;
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'openai',
            model: 'hosted-model',
            baseUrl: 'https://api.openai.com/v1',
            authentication: 'api-key',
        });
        mocks.usesStrictCloudToolSchemas.mockReturnValue(false);
        mocks.isWebLlmLoaded.mockReturnValue(true);
        mocks.providerStartFailure.value = null;
        mocks.spoiledRequest.value = null;
        mocks.llmStatus.value = { state: 'idle' };
    });

    afterEach(() => {
        agentRunLifecycle.clear();
        agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
        vi.unstubAllGlobals();
    });

    it('replays actual contrasting musical query receipts to a hosted provider with MIDI disclosure', async () => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const database = installTransactionalIndexedDb();
        try {
            await createCrdtProject('Hosted musical evidence');
            const track = createTrack({ id: 'hosted-track', name: 'Phrase', kind: 'midi' });
            const clip = {
                id: 'hosted-clip',
                trackId: track.id,
                name: 'Phrase',
                type: 'midi' as const,
                startBeat: 0,
                endBeat: 4,
                muted: false,
                locked: false,
                color: '',
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };
            track.clips = [clip];
            setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
            clipSelectionStore.set({ selectedClipId: clip.id, selectedClipIds: [clip.id], marqueeSelection: null });
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: '405e744b-dead-843a-9395-86fdcd66368c',
                keyRoot: 7,
                scaleName: 'minor',
            });
            chordTrackStore.set({
                enabled: true,
                events: [{ id: 'g-minor', beat: 0, root: 7, quality: 'minor', duration: 4 }],
            });
            mocks.backendChain.value = ['cloud'];
            async function readPhrase(pitch: number) {
                const note = { id: 'hosted-note', pitch, startBeat: 0, duration: 1, velocity: 90 };
                setMidiStoreState({ ...structuredClone(defaultMidiStoreState), notesByClipId: { [clip.id]: [note] } });
                const projection = projectPianoRollTakeNotes(clip, track.id, null, [note]);
                setPianoRollSelection(clip.id, [note.id], [clip.id], [{ clipId: clip.id, projection }]);
                const binding = captureMusicalContentBinding();
                mocks.generateCloudToolCalls.mockReset();
                const schemas = [...getPlanningProviderToolSchemas(), jointInterpretationSchema()];
                const providerContext = buildAgentContext({
                    fixedPolicy: 'system',
                    prompt: 'Read the phrase.',
                    context: getProjectContext(),
                    projectRevision: 'revision',
                }).message;
                const intake = nonAcousticMetricIntakeTurn({
                    modeId: 'edit',
                    targetObjectIds: [clip.id],
                    dimensions: ['midi-content'],
                })(providerContext, schemas);
                mocks.generateCloudToolCalls
                    .mockResolvedValueOnce({
                        providerRequestId: null,
                        calls: [{ ...intake[0], id: 'interpret' }],
                        strictToolSchemas: false,
                        usage: null,
                    })
                    .mockResolvedValueOnce({
                        providerRequestId: null,
                        calls: [
                            {
                                id: 'phrase',
                                name: 'project.query',
                                arguments: {
                                    type: 'musical-content',
                                    filters: { stableId: clip.id, startBeat: 0, endBeat: 4 },
                                    page: { limit: 10 },
                                },
                            },
                        ],
                        strictToolSchemas: false,
                        usage: null,
                    })
                    .mockResolvedValueOnce({
                        providerRequestId: null,
                        calls: [],
                        strictToolSchemas: false,
                        usage: null,
                    });
                const attempts: ProviderAttemptAdmission[] = [];
                const authority = {
                    schemaVersion: 1 as const,
                    authorityId: 'a',
                    catalogId: 'catalog',
                    requestDigest: 'request',
                    revision: 'revision',
                    selection: { trackId: track.id, clipId: clip.id, clipIds: [clip.id], activeView: 'clip' as const },
                    mode: 'edit' as const,
                    targets: [
                        {
                            provenance: 'contextual-selection' as const,
                            objectType: 'clip' as const,
                            objectIds: [clip.id],
                            parentTrackId: track.id,
                        },
                    ],
                    editDimensions: ['midi-content' as const],
                    prohibitions: [],
                    creationSlots: [],
                    uncertainty: 'none' as const,
                };
                let admitted = false;
                const result = await runApplicationOwnedToolLoop({
                    loopId: `hosted-${String(pitch)}`,
                    musicalContentBinding: binding,
                    readCreativeAuthority: () => (admitted ? authority : undefined),
                    interpretation: {
                        toolName: 'selectCreativeInterpretation',
                        admit: () => {
                            admitted = true;
                            return { status: 'admitted', receipt: { data: {}, summary: 'admitted' } };
                        },
                    },
                    terminalToolNames: new Set(['command.batch.propose']),
                    requestTurn: ({ receiptContext, directive, history, budgetNote }) =>
                        generateToolPlanningOutcome(
                            'system',
                            receiptContext ?? 'Read the phrase.',
                            schemas,
                            undefined,
                            'Read the phrase.',
                            undefined,
                            undefined,
                            (attempt) => {
                                attempts.push(attempt);
                                return { status: 'admitted' };
                            },
                            directive,
                            { firstUserMessage: 'Read the phrase.', history, budgetNote }
                        ),
                }).catch((error: unknown) => {
                    if (error instanceof ApplicationOwnedToolLoopRequestError) {
                        throw error.originalError;
                    }
                    throw error;
                });
                expect(result.receipts).toEqual(
                    expect.arrayContaining([expect.objectContaining({ toolName: 'project.query', status: 'success' })])
                );
                expect(attempts).toHaveLength(3);
                expect(attempts[2]!.request.dataCategories).toContain('midi');
                return attempts[2]!.request.messages
                    .filter((message) => message.role === 'tool')
                    .map((message) => message.content)
                    .join('\n');
            }
            const first = await readPhrase(67);
            const second = await readPhrase(70);
            expect(first).toContain('"pitch":67');
            expect(second).toContain('"pitch":70');
            expect(first).toContain('"quality":"minor"');
            expect(first).not.toEqual(second);
        } finally {
            mocks.generateCloudToolCalls.mockReset();
            clipSelectionStore.set({ selectedClipId: null, selectedClipIds: [], marqueeSelection: null });
            await database.dispose();
        }
    });

    it('offers hosted clarification while musical evidence is pending and leaves notes unchanged', async () => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const database = installTransactionalIndexedDb();
        try {
            await createCrdtProject('Hosted musical clarification');
            const track = createTrack({ id: 'clarify-track', name: 'Phrase', kind: 'midi' });
            const clip = {
                id: 'clarify-clip',
                trackId: track.id,
                name: 'Phrase',
                type: 'midi' as const,
                startBeat: 0,
                endBeat: 4,
                muted: false,
                locked: false,
                color: '',
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };
            track.clips = [clip];
            setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [track] });
            clipSelectionStore.set({ selectedClipId: clip.id, selectedClipIds: [clip.id], marqueeSelection: null });
            const note = { id: 'note', pitch: 67, startBeat: 0, duration: 1, velocity: 90 };
            setMidiStoreState({ ...structuredClone(defaultMidiStoreState), notesByClipId: { [clip.id]: [note] } });
            const projection = projectPianoRollTakeNotes(clip, track.id, null, [note]);
            setPianoRollSelection(clip.id, [note.id], [clip.id], [{ clipId: clip.id, projection }]);
            const binding = captureMusicalContentBinding();
            const beforeRevision = captureProjectRevision();
            const beforeMidi = structuredClone(midiStore.value);
            const schemas = [...getPlanningProviderToolSchemas(), jointInterpretationSchema()];
            const context = buildAgentContext({
                fixedPolicy: 'system',
                prompt: 'Read the phrase.',
                context: getProjectContext(),
                projectRevision: 'revision',
            }).message;
            const intake = nonAcousticMetricIntakeTurn({
                modeId: 'edit',
                targetObjectIds: [clip.id],
                dimensions: ['midi-content'],
            })(context, schemas);
            const authority = {
                schemaVersion: 1 as const,
                authorityId: 'a',
                catalogId: 'catalog',
                requestDigest: 'request',
                revision: 'revision',
                selection: { trackId: track.id, clipId: clip.id, clipIds: [clip.id], activeView: 'clip' as const },
                mode: 'edit' as const,
                targets: [
                    {
                        provenance: 'contextual-selection' as const,
                        objectType: 'clip' as const,
                        objectIds: [clip.id],
                        parentTrackId: track.id,
                    },
                ],
                editDimensions: ['midi-content' as const],
                prohibitions: [],
                creationSlots: [],
                uncertainty: 'none' as const,
            };
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls.mockReset();
            mocks.generateCloudToolCalls.mockResolvedValueOnce({
                providerRequestId: null,
                calls: [{ ...intake[0], id: 'interpret' }],
                strictToolSchemas: false,
                usage: null,
            });
            const fetchRequest = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
                if (typeof init?.body !== 'string') {
                    throw new TypeError('Expected a serialized request body');
                }
                const body = JSON.parse(init.body);
                expect(body.tools.map((tool: ToolSchema) => tool.function.name)).toEqual([
                    'project_query',
                    'command_batch_decline',
                ]);
                expect(body.tool_choice).toBe('required');
                return new Response(
                    JSON.stringify({
                        id: 'hosted-decline',
                        choices: [
                            {
                                finish_reason: 'tool_calls',
                                message: {
                                    tool_calls: [
                                        {
                                            id: 'decline',
                                            type: 'function',
                                            function: {
                                                name: 'command_batch_decline',
                                                arguments: JSON.stringify({
                                                    kind: 'clarify',
                                                    reason: 'Which phrase?',
                                                    questions: ['Which phrase?'],
                                                }),
                                            },
                                        },
                                    ],
                                },
                            },
                        ],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                );
            });
            vi.stubGlobal('fetch', fetchRequest);
            mocks.generateCloudToolCalls.mockImplementationOnce(
                (
                    systemPrompt: string,
                    userMessage: string,
                    advertised: ToolSchema[],
                    maxOutputTokens: number,
                    directive: HostedToolChoiceDirective,
                    signal?: AbortSignal
                ) => {
                    expect(directive).toEqual({
                        mode: 'required',
                        toolNames: ['project.query', 'command.batch.decline'],
                        parallelToolCalls: false,
                    });
                    return generateOpenAiCompatibleToolCalls({
                        runtime: compatibleRuntime,
                        systemPrompt,
                        userMessage,
                        toolSchemas: advertised,
                        maxOutputTokens,
                        directive,
                        signal,
                    });
                }
            );
            let admitted = false;
            const result = await runApplicationOwnedToolLoop({
                loopId: 'hosted-clarify',
                musicalContentBinding: binding,
                readCreativeAuthority: () => (admitted ? authority : undefined),
                interpretation: {
                    toolName: 'selectCreativeInterpretation',
                    admit: () => {
                        admitted = true;
                        return { status: 'admitted', receipt: { data: {}, summary: 'admitted' } };
                    },
                },
                terminalToolNames: new Set(['command.batch.propose', 'command.batch.decline']),
                requestTurn: ({ receiptContext, directive, history, budgetNote }) =>
                    generateToolPlanningOutcome(
                        'system',
                        receiptContext ?? context,
                        schemas,
                        undefined,
                        'Read the phrase.',
                        undefined,
                        undefined,
                        undefined,
                        directive,
                        { firstUserMessage: context, history, budgetNote }
                    ),
            }).catch((error: unknown) => {
                if (error instanceof ApplicationOwnedToolLoopRequestError) {
                    throw error.originalError;
                }
                throw error;
            });
            expect(result).toMatchObject({ status: 'complete', decline: { kind: 'clarify', reason: 'Which phrase?' } });
            expect(result.receipts.some((receipt) => receipt.toolName === 'project.query')).toBe(false);
            expect(fetchRequest).toHaveBeenCalledOnce();
            expect(midiStore.value).toEqual(beforeMidi);
            expect(captureProjectRevision()).toBe(beforeRevision);
        } finally {
            mocks.generateCloudToolCalls.mockReset();
            clipSelectionStore.set({ selectedClipId: null, selectedClipIds: [], marqueeSelection: null });
            await database.dispose();
        }
    });

    it('dispatches a hosted provider through the provider-neutral tool protocol', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: false,
            usage: null,
        });
        const onProviderResult = vi.fn();

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                onProviderResult
            )
        ).resolves.toMatchObject({
            status: 'complete',
            toolCalls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
        });
        expect(mocks.generateCloudToolCalls).toHaveBeenCalledOnce();
        expect(onProviderResult).toHaveBeenCalledWith(
            expect.objectContaining({
                strictToolSchemas: false,
                cacheWriteInputTokens: null,
                usage: expect.objectContaining({ provenance: 'unavailable' }),
            })
        );
        expect(mocks.llmStatusSet).toHaveBeenLastCalledWith({
            state: 'ready',
            backend: 'cloud',
            modelId: 'hosted-model',
        });
    });

    describe('project.query filters on a non-strict hosted provider', () => {
        function projectQuerySchemas(): ToolSchema[] {
            return getAgentToolCatalogSchemas().filter((schema) => schema.function.name === 'project.query');
        }

        function replyWithQueryArguments(
            queryArguments: Record<string, unknown>,
            strictness: { strictToolSchemas: boolean; nonStrictToolNames?: string[] } = { strictToolSchemas: false }
        ): void {
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls.mockResolvedValue({
                providerRequestId: null,
                calls: [{ id: 'query-call', name: 'project.query', arguments: queryArguments }],
                ...strictness,
                usage: null,
            });
        }

        /** The loop's own turn, which says it answers a schema-invalid call with a receipt. */
        function planLoopTurn() {
            return generateToolPlanningOutcome(
                'system',
                'find the lead vocal',
                projectQuerySchemas(),
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                {
                    firstUserMessage: 'find the lead vocal',
                    history: [],
                    budgetNote: '',
                    answersSchemaInvalidCalls: true,
                }
            );
        }

        it('admits a filter the owner publishes', async () => {
            replyWithQueryArguments({ type: 'object', filters: { exactName: 'Lead Vocal' } });

            await expect(
                generateToolPlanningOutcome('system', 'find the lead vocal', projectQuerySchemas())
            ).resolves.toMatchObject({
                status: 'complete',
                toolCalls: [
                    { name: 'project.query', arguments: { type: 'object', filters: { exactName: 'Lead Vocal' } } },
                ],
            });
        });

        // Red when admission still fails the attempt for a call the provider never held to its schema,
        // or admits it without saying where it misses, which the loop's receipt names to the model.
        it.each([
            {
                label: 'an unknown filter key',
                filters: { unknownFilter: 'x' },
                violation: { kind: 'undeclared-property', path: '/filters/unknownFilter' },
            },
            {
                label: 'a wrong-typed filter value',
                filters: { startBeat: '4' },
                violation: { kind: 'invalid-value', path: '/filters/startBeat' },
            },
        ])('admits $label as a recoverable schema violation the loop answers', async ({ filters, violation }) => {
            replyWithQueryArguments({ type: 'object', filters });

            await expect(planLoopTurn()).resolves.toMatchObject({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'query-call',
                        name: 'project.query',
                        arguments: { type: 'object', filters },
                        argumentSchemaViolation: violation,
                    },
                ],
                proposal: null,
            });
        });

        // Red when Anthropic's per-tool strictness is read as the request's: a tool its strict budget
        // sent loose is no more enforced than one on a non-strict request.
        it('admits the violation from a tool a strict request sent without strict enforcement', async () => {
            replyWithQueryArguments(
                { type: 'object', filters: { startBeat: '4' } },
                { strictToolSchemas: true, nonStrictToolNames: ['project.query'] }
            );

            await expect(planLoopTurn()).resolves.toMatchObject({
                status: 'complete',
                toolCalls: [{ argumentSchemaViolation: { kind: 'invalid-value', path: '/filters/startBeat' } }],
            });
        });

        // Red when the violation is admitted where the provider enforced the schema, which only a broken
        // stream can violate, or for a caller that has no receipt to answer it with.
        it.each([
            { label: 'a strict-schema request', strictness: { strictToolSchemas: true }, answers: true },
            {
                label: 'a strict request that names other tools loose',
                strictness: { strictToolSchemas: true, nonStrictToolNames: ['answer.respond'] },
                answers: true,
            },
            { label: 'a caller that does not answer it', strictness: { strictToolSchemas: false }, answers: false },
        ])('still fails the attempt on $label', async ({ strictness, answers }) => {
            replyWithQueryArguments({ type: 'object', filters: { startBeat: '4' } }, strictness);

            if (answers) {
                await expect(planLoopTurn()).rejects.toThrow('The model provider request failed.');
                return;
            }
            await expect(
                generateToolPlanningOutcome('system', 'find the lead vocal', projectQuerySchemas())
            ).rejects.toThrow('The model provider request failed.');
        });
    });

    describe('project.query on a strict hosted provider', () => {
        function isRecord(value: unknown): value is Record<string, unknown> {
            return typeof value === 'object' && value !== null && !Array.isArray(value);
        }

        function isNullable(node: Record<string, unknown>): boolean {
            return Array.isArray(node.type) && node.type.includes('null');
        }

        /** The reply a strict model sends: every property the projection made nullable is null. */
        function unsetOptionals(projected: Record<string, unknown>): Record<string, unknown> {
            const properties = isRecord(projected.properties) ? projected.properties : {};
            const reply: Record<string, unknown> = {};
            for (const [key, property] of Object.entries(properties)) {
                if (!isRecord(property)) {
                    continue;
                }
                if (isNullable(property)) {
                    reply[key] = null;
                } else if (property.type === 'object') {
                    reply[key] = unsetOptionals(property);
                }
            }
            return reply;
        }

        it('reads the nulls a strict reply sends for unset optional arguments as absent', async () => {
            const projectQuery = getAgentToolCatalogSchemas().find(
                (schema) => schema.function.name === 'project.query'
            );
            if (projectQuery === undefined) {
                throw new Error('project.query is not published');
            }
            const projected = projectOpenAiStrictToolSchema(projectQuery).function.parameters;
            const projectedFilters = isRecord(projected.properties) ? projected.properties.filters : undefined;
            if (!isRecord(projectedFilters)) {
                throw new Error('project.query publishes no filters schema');
            }
            const strictReply = {
                ...unsetOptionals(projected),
                type: 'object',
                filters: { ...unsetOptionals(projectedFilters), exactName: 'Lead Vocal' },
            };
            expect(strictReply).toMatchObject({
                page: null,
                sinceRevision: null,
                filters: { muted: null, startBeat: null },
            });
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls.mockResolvedValue({
                providerRequestId: null,
                calls: [{ id: 'query-call', name: 'project.query', arguments: strictReply }],
                strictToolSchemas: true,
                usage: null,
            });

            const outcome = await generateToolPlanningOutcome('system', 'find the lead vocal', [projectQuery]);

            expect(outcome.status).toBe('complete');
            expect(outcome.status === 'complete' && outcome.toolCalls).toEqual([
                {
                    id: 'query-call',
                    name: 'project.query',
                    arguments: { type: 'object', filters: { exactName: 'Lead Vocal' } },
                },
            ]);
        });
    });

    it('admits a hosted proposal with nonempty command arguments through the wire schema', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        const assistantItems = [{ type: 'function_call', call_id: 'proposal-1' }];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'proposal-1',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [
                            { name: 'addDevice', argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}' },
                        ],
                        list: null,
                        plan: null,
                        compiledCallIds: null,
                    },
                },
            ],
            assistantItems,
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!]);

        expect(outcome).toMatchObject({
            status: 'complete',
            toolCalls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [
                            { name: 'addDevice', arguments: { trackId: 'track-kick', deviceType: 'builtin-eq' } },
                        ],
                    },
                },
            ],
            providerTurn: { provider: 'openai', assistantItems },
        });
    });

    it('decodes semantic-list arguments while retaining the structured plan and provider replay', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        const plan = {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: 'Add EQ to Kick',
            constraints: [],
            scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
            capabilityIds: [],
            assetIds: [],
            alternatives: [],
            validationStrategy: [],
            stoppingConditions: [],
        };
        const assistantItems = [{ type: 'tool_use', id: 'proposal-2' }];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'proposal-2',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: null,
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'eq',
                                    name: 'addDevice',
                                    argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}',
                                },
                            ],
                        },
                        plan,
                        compiledCallIds: null,
                    },
                },
            ],
            assistantItems,
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!]);

        expect(outcome).toMatchObject({
            status: 'complete',
            toolCalls: [
                {
                    arguments: {
                        list: { items: [{ arguments: { trackId: 'track-kick', deviceType: 'builtin-eq' } }] },
                        plan,
                    },
                },
            ],
            proposal: expect.objectContaining({ objective: 'Add EQ to Kick' }),
            providerTurn: { assistantItems },
        });
    });

    it.each([
        ['malformed JSON', '{'],
        ['a non-object value', '[]'],
        ['duplicate keys', '{"trackId":"track-kick","trackId":"other"}'],
    ])('rejects hosted proposal leaves containing %s', async (_reason, argumentsJson) => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'invalid-proposal',
                    name: 'command.batch.propose',
                    arguments: { commands: [{ name: 'addDevice', argumentsJson }] },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!])).resolves.toEqual({
            status: 'rejected',
            reason: 'Hosted proposal arguments are invalid.',
        });
    });

    it.each([
        ['a missing argument leaf', { name: 'addDevice' }],
        ['mixed encoded and object leaves', { name: 'addDevice', argumentsJson: '{}', arguments: {} }],
        [
            'mixed encoded and null object leaves',
            {
                name: 'addDevice',
                argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}',
                arguments: null,
            },
        ],
    ])('rejects hosted proposal items with %s', async (_reason, item) => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'invalid-proposal', name: 'command.batch.propose', arguments: { commands: [item] } }],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!])).rejects.toThrow(
            'The model provider request failed.'
        );
    });

    it('rejects a hosted semantic-list item carrying encoded and null object leaves', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'invalid-proposal',
                    name: 'command.batch.propose',
                    arguments: {
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'eq',
                                    name: 'addDevice',
                                    argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}',
                                    arguments: null,
                                },
                            ],
                        },
                    },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!])).rejects.toThrow(
            'The model provider request failed.'
        );
    });

    it('retains compiled-only selection with an empty hosted commands array', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'compiled-only',
                    name: 'command.batch.propose',
                    arguments: { commands: [], compiledCallIds: ['compile-1'] },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'use the compiled transform', [proposalSchema!]);
        expect(outcome).toMatchObject({
            status: 'complete',
            toolCalls: [{ arguments: { commands: [], compiledCallIds: ['compile-1'] } }],
        });
    });

    // Red when the strict wire loses a refinement's `refines`, or keeps the `null` an OpenAI strict
    // reply must send for it when the proposal refines nothing, which the canonical schema refuses.
    it.each([
        { label: 'carries the confirmation id a strict reply names', refines: 'prompt-confirmation-pending' },
        { label: 'drops the null a strict reply sends for no refinement', refines: null },
    ])('$label in refines', async ({ refines }) => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'refinement-1',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [{ name: 'setTrackGain', argumentsJson: '{"trackId":"track-kick","gainDb":-1.5}' }],
                        list: null,
                        plan: null,
                        compiledCallIds: null,
                        refines,
                    },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'less, make it 1.5', [proposalSchema!]);

        const advertised: unknown = mocks.generateCloudToolCalls.mock.calls[0]?.[2];
        expect(advertised).toHaveProperty([0, 'function', 'parameters', 'properties', 'refines', 'type'], 'string');
        const expected: Record<string, unknown> = {
            commands: [{ name: 'setTrackGain', arguments: { trackId: 'track-kick', gainDb: -1.5 } }],
        };
        if (refines !== null) {
            expected.refines = refines;
        }
        expect(outcome.status === 'complete' ? outcome.toolCalls[0]?.arguments : null).toEqual(expected);
    });

    describe('recipe preview reference admission', () => {
        const semantic = {
            schemaVersion: 1,
            items: [{ id: 'gain', name: 'setTrackGain', arguments: { trackId: 'drums', gainDb: -3 } }],
        };
        const strictSemantic = {
            schemaVersion: 1,
            items: [
                {
                    id: 'gain',
                    name: 'setTrackGain',
                    argumentsJson: JSON.stringify({ trackId: 'drums', gainDb: -3 }),
                },
            ],
        };
        it.each([
            ['strict-hosted', 'recipe'],
            ['hosted', 'recipe'],
            ['webllm', 'recipe'],
            ['strict-hosted', 'semantic'],
            ['hosted', 'semantic'],
            ['webllm', 'semantic'],
            ['strict-hosted', 'project'],
            ['hosted', 'project'],
            ['webllm', 'project'],
        ] as const)('admits the %s %s source through production inference', async (backend, source) => {
            const local = backend === 'webllm';
            const strict = backend === 'strict-hosted';
            mocks.backendChain.value = local ? ['webllm'] : ['cloud'];
            mocks.usesStrictCloudToolSchemas.mockReturnValue(strict);
            const args: Record<string, unknown> = {
                scope: { kind: 'master' },
                range: { startBeat: 0, endBeat: 8 },
                subject: source === 'project' ? 'project' : 'preview',
            };
            if (strict) {
                args.scope = { kind: 'master', ids: null };
                args.range = { startBeat: 0, endBeat: 8, sectionId: null };
                args.metrics = null;
            }
            if (source === 'recipe') {
                args.recipeCallId = 'expand-1';
            } else if (strict) {
                args.recipeCallId = null;
            }
            if (source === 'semantic') {
                if (strict) {
                    args.proposal = strictSemantic;
                } else {
                    args.proposal = semantic;
                }
            } else if (strict) {
                args.proposal = null;
            }
            const call = { id: 'measure-1', name: 'analysis.measure', arguments: args };
            if (local) {
                mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [call] });
            } else {
                mocks.generateCloudToolCalls.mockResolvedValue({
                    providerRequestId: null,
                    calls: [call],
                    strictToolSchemas: strict,
                    usage: null,
                });
            }
            const tool = getPlanningProviderToolSchemas().find((entry) => entry.function.name === 'analysis.measure');
            if (tool === undefined) {
                throw new Error('Missing analysis.measure');
            }
            const result = await generateToolPlanningOutcome('system', 'preview expansion', [tool]);
            expect(result.status).toBe('complete');
            if (result.status !== 'complete') {
                throw new Error('Expected admitted tool call');
            }
            const admitted = result.toolCalls[0]?.arguments;
            expect(admitted).not.toHaveProperty(source === 'recipe' ? 'proposal' : 'recipeCallId');
            expect(parseAnalysisMeasureArguments(admitted)).toMatchObject({
                status: 'valid',
                value: { subject: { kind: source === 'project' ? 'project' : 'preview' } },
            });
            if (source === 'recipe') {
                expect(admitted).toHaveProperty('recipeCallId', 'expand-1');
            }
            if (source === 'semantic') {
                expect(admitted).toHaveProperty('proposal', semantic);
            }
        });
    });

    // Red when a strict host is shown the open arguments object of a measured proposal, or the
    // encoded leaves of a preview measurement are not restored before the loop reads them.
    it('encodes a preview measurement’s proposal leaves for a strict host and decodes the reply', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const measureSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'analysis.measure'
        );
        expect(measureSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'measure-1',
                    name: 'analysis.measure',
                    arguments: {
                        scope: { kind: 'tracks', ids: ['track-kick'] },
                        range: { startBeat: 0, endBeat: 8 },
                        subject: 'preview',
                        proposal: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'eq',
                                    name: 'addDevice',
                                    argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}',
                                },
                            ],
                        },
                    },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'make the kick punchier', [measureSchema!]);

        const advertised: unknown = mocks.generateCloudToolCalls.mock.calls[0]?.[2];
        const proposalItem = [0, 'function', 'parameters', 'properties', 'proposal', 'properties', 'items', 'items'];
        expect(advertised).toHaveProperty([...proposalItem, 'properties', 'argumentsJson', 'type'], 'string');
        expect(advertised).not.toHaveProperty([...proposalItem, 'properties', 'arguments']);
        expect(outcome).toMatchObject({
            status: 'complete',
            toolCalls: [
                {
                    name: 'analysis.measure',
                    arguments: {
                        subject: 'preview',
                        proposal: {
                            items: [{ id: 'eq', arguments: { trackId: 'track-kick', deviceType: 'builtin-eq' } }],
                        },
                    },
                },
            ],
        });
    });

    it('keeps non-strict compatible proposals in the canonical object format', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({ provider: 'openai-compatible', model: 'compatible-model' });
        mocks.usesStrictCloudToolSchemas.mockReturnValue(false);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'compatible-proposal',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [
                            { name: 'addDevice', arguments: { trackId: 'track-kick', deviceType: 'builtin-eq' } },
                        ],
                    },
                },
            ],
            strictToolSchemas: false,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!]);

        expect(outcome).toMatchObject({ status: 'complete' });
        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[2]).toEqual([proposalSchema]);
        expect(outcome.status === 'complete' ? outcome.toolCalls[0]?.arguments : null).toEqual({
            commands: [{ name: 'addDevice', arguments: { trackId: 'track-kick', deviceType: 'builtin-eq' } }],
        });
    });

    it('rejects a hosted proposal carrying both ordinary forms before the application loop', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
        const proposalSchema = getPlanningProviderToolSchemas().find(
            (schema) => schema.function.name === 'command.batch.propose'
        );
        expect(proposalSchema).toBeDefined();
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'conflicting-proposal',
                    name: 'command.batch.propose',
                    arguments: {
                        commands: [
                            { name: 'addDevice', argumentsJson: '{"trackId":"track-kick","deviceType":"builtin-eq"}' },
                        ],
                        list: { schemaVersion: 1, items: [{ id: 'eq', name: 'addDevice', argumentsJson: '{}' }] },
                    },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'add EQ to Kick', [proposalSchema!])).resolves.toEqual({
            status: 'rejected',
            reason: 'Hosted proposal arguments are invalid.',
        });
    });

    it('reports the provider-reported usage block for a completed hosted tool plan', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'anthropic',
            model: 'hosted-model',
            baseUrl: 'https://api.anthropic.com',
            authentication: 'api-key',
        });
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cacheReadInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
            },
        });
        agentRunLifecycle.create({
            runId: 'run-hosted-usage',
            request: 'mute the first track',
            mode: 'plan',
            createdRevision: null,
            requestedRoute: 'cloud',
        });
        const onProviderResult = vi.fn((result: ModelProviderResult) => {
            recordAgentProviderUsage('run-hosted-usage', result, 'attempt-hosted-usage');
        });

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                onProviderResult
            )
        ).resolves.toMatchObject({ status: 'complete' });

        expect(onProviderResult).toHaveBeenCalledOnce();
        expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
            status: 'complete',
            strictToolSchemas: true,
            cacheWriteInputTokens: 8,
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cachedInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
                provenance: 'provider-reported',
            },
        });
        expect(agentRunLifecycle.get('run-hosted-usage')?.providerUsage[0]).toMatchObject({
            inputTokens: 63,
            outputTokens: 9,
            cachedInputTokens: 5,
            cacheWriteInputTokens: 8,
        });
        expect(getProviderRouteView({ runId: 'run-hosted-usage', candidates: [] })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 72,
                actual: 72,
                provenance: 'provider-reported',
                final: true,
            },
        ]);
    });

    it('retains billed hosted usage when local admission rejects required tool arguments', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'anthropic',
            model: 'hosted-model',
            baseUrl: 'https://api.anthropic.com',
            authentication: 'api-key',
        });
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: null } }],
            strictToolSchemas: true,
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cacheReadInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
            },
        });
        agentRunLifecycle.create({
            runId: 'run-locally-rejected-hosted-usage',
            request: 'mute the first track',
            mode: 'plan',
            createdRevision: null,
            requestedRoute: 'cloud',
        });
        const onProviderResult = vi.fn((result: ModelProviderResult) => {
            recordAgentProviderUsage('run-locally-rejected-hosted-usage', result, 'attempt-local-rejection');
        });

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                onProviderResult
            )
        ).rejects.toThrow('The model provider request failed.');

        expect(onProviderResult).toHaveBeenCalledOnce();
        expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
            status: 'failed',
            output: { toolCalls: [] },
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cachedInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
                provenance: 'provider-reported',
            },
        });
        expect(agentRunLifecycle.get('run-locally-rejected-hosted-usage')?.providerUsage).toHaveLength(1);
        expect(agentRunLifecycle.get('run-locally-rejected-hosted-usage')?.providerUsage[0]).toMatchObject({
            status: 'failed',
            inputTokens: 63,
            outputTokens: 9,
            cachedInputTokens: 5,
            cacheWriteInputTokens: 8,
        });
        expect(getProviderRouteView({ runId: 'run-locally-rejected-hosted-usage', candidates: [] })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 72,
                actual: 72,
                provenance: 'provider-reported',
                final: true,
            },
        ]);
    });

    it('retains billed hosted usage once when local admission rejects excess tool calls', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'anthropic',
            model: 'hosted-model',
            baseUrl: 'https://api.anthropic.com',
            authentication: 'api-key',
        });
        expect(configureAgentResourceLimits({ maxProviderToolCalls: 1 })).toMatchObject({ status: 'configured' });
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                { id: 'provider-call-1', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } },
                { id: 'provider-call-2', name: 'muteTrack', arguments: { trackId: 'track-2', muted: false } },
            ],
            strictToolSchemas: true,
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cacheReadInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
            },
        });
        agentRunLifecycle.create({
            runId: 'run-tool-count-rejected-hosted-usage',
            request: 'mute the first track and unmute the second track',
            mode: 'plan',
            createdRevision: null,
            requestedRoute: 'cloud',
        });
        const onProviderResult = vi.fn((result: ModelProviderResult) => {
            recordAgentProviderUsage('run-tool-count-rejected-hosted-usage', result, 'attempt-tool-count-rejection');
        });

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track and unmute the second track',
                toolSchemas,
                undefined,
                'mute the first track and unmute the second track',
                onProviderResult
            )
        ).rejects.toThrow('The model provider request failed.');

        expect(onProviderResult).toHaveBeenCalledOnce();
        expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
            status: 'partial',
            finishReason: 'error',
            failure: { code: 'provider-attempt-failed' },
            output: {
                toolCalls: [
                    { id: 'provider-call-1', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } },
                ],
            },
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cachedInputTokens: 5,
                cacheWriteInputTokens: 8,
                reasoningTokens: 5,
                provenance: 'provider-reported',
            },
        });
        expect(agentRunLifecycle.get('run-tool-count-rejected-hosted-usage')?.providerUsage).toHaveLength(1);
        expect(agentRunLifecycle.get('run-tool-count-rejected-hosted-usage')?.providerUsage[0]).toMatchObject({
            status: 'partial',
            inputTokens: 63,
            outputTokens: 9,
            cachedInputTokens: 5,
            cacheWriteInputTokens: 8,
        });
        expect(getProviderRouteView({ runId: 'run-tool-count-rejected-hosted-usage', candidates: [] })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 72,
                actual: 72,
                provenance: 'provider-reported',
                final: true,
            },
        ]);
    });

    it('attributes provider-reported usage from a rejected hosted tool plan to the reported result', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'anthropic',
            model: 'hosted-model',
            baseUrl: 'https://api.anthropic.com',
            authentication: 'api-key',
        });
        mocks.generateCloudToolCalls.mockRejectedValue(
            new ToolPlanningRejectedError('Hosted AI returned a non-tool response instead of a tool-call batch', {
                inputTokens: 120,
                outputTokens: 8,
                cacheReadInputTokens: 100,
                cacheWriteInputTokens: 7,
                reasoningTokens: 6,
            })
        );
        agentRunLifecycle.create({
            runId: 'run-rejected-hosted-usage',
            request: 'mute the first track',
            mode: 'plan',
            createdRevision: null,
            requestedRoute: 'cloud',
        });
        const onProviderResult = vi.fn((result: ModelProviderResult) => {
            recordAgentProviderUsage('run-rejected-hosted-usage', result, 'attempt-rejected-hosted-usage');
        });

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                onProviderResult
            )
        ).resolves.toMatchObject({ status: 'rejected' });

        expect(onProviderResult).toHaveBeenCalledOnce();
        expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
            status: 'failed',
            finishReason: 'error',
            usage: {
                inputTokens: 120,
                outputTokens: 8,
                cachedInputTokens: 100,
                cacheWriteInputTokens: 7,
                reasoningTokens: 6,
                provenance: 'provider-reported',
            },
        });
        expect(agentRunLifecycle.get('run-rejected-hosted-usage')?.providerUsage).toHaveLength(1);
        expect(agentRunLifecycle.get('run-rejected-hosted-usage')?.providerUsage[0]).toMatchObject({
            status: 'failed',
            inputTokens: 120,
            outputTokens: 8,
            cachedInputTokens: 100,
            cacheWriteInputTokens: 7,
        });
        expect(getProviderRouteView({ runId: 'run-rejected-hosted-usage', candidates: [] })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 128,
                actual: 128,
                provenance: 'provider-reported',
                final: true,
            },
        ]);
    });

    it('records compatible protocol-rejection usage from the real adapter without compiling a choice', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'openai-compatible',
            model: 'compatible-model',
            baseUrl: 'http://localhost:1234/v1',
            authentication: 'none',
        });
        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>().mockResolvedValue(
                new Response(
                    JSON.stringify({
                        id: 'compatible-request-1',
                        choices: [
                            {
                                finish_reason: 'tool_calls',
                                message: {
                                    tool_calls: [
                                        {
                                            function: {
                                                name: 'muteTrack',
                                                arguments: '{"trackId":"track-1","muted":true}',
                                            },
                                        },
                                    ],
                                },
                            },
                            {
                                finish_reason: 'tool_calls',
                                message: {
                                    tool_calls: [
                                        {
                                            function: {
                                                name: 'muteTrack',
                                                arguments: '{"trackId":"track-2","muted":false}',
                                            },
                                        },
                                    ],
                                },
                            },
                        ],
                        usage: { prompt_tokens: 63, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 5 } },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                )
            )
        );
        mocks.generateCloudToolCalls.mockImplementation(
            (
                systemPrompt: string,
                userMessage: string,
                schemas: readonly ToolSchema[],
                maxOutputTokens: number,
                directive: HostedToolChoiceDirective,
                signal?: AbortSignal
            ) =>
                generateOpenAiCompatibleToolCalls({
                    runtime: compatibleRuntime,
                    systemPrompt,
                    userMessage,
                    toolSchemas: schemas,
                    maxOutputTokens,
                    directive,
                    signal,
                })
        );
        agentRunLifecycle.create({
            runId: 'run-compatible-protocol-usage',
            request: 'mute the first track',
            mode: 'plan',
            createdRevision: null,
            requestedRoute: 'cloud',
        });
        const onProviderResult = vi.fn((result: ModelProviderResult) => {
            recordAgentProviderUsage('run-compatible-protocol-usage', result, 'attempt-compatible-protocol-usage');
        });

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                onProviderResult
            )
        ).rejects.toMatchObject({ code: 'provider-attempt-failed', retryable: true });

        expect(mocks.generateCloudToolCalls).toHaveBeenCalledOnce();
        expect(onProviderResult).toHaveBeenCalledOnce();
        expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
            provider: 'openai-compatible',
            model: 'compatible-model',
            status: 'failed',
            failure: { code: 'provider-attempt-failed', retryable: true },
            output: { toolCalls: [] },
            usage: {
                inputTokens: 63,
                outputTokens: 9,
                cachedInputTokens: 5,
                cacheWriteInputTokens: null,
                provenance: 'provider-reported',
            },
        });
        expect(agentRunLifecycle.get('run-compatible-protocol-usage')?.providerUsage).toHaveLength(1);
        expect(getProviderRouteView({ runId: 'run-compatible-protocol-usage', candidates: [] })?.actual).toMatchObject({
            provider: 'openai-compatible',
            model: 'compatible-model',
        });
        expect(getProviderRouteView({ runId: 'run-compatible-protocol-usage', candidates: [] })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 72,
                actual: 72,
                provenance: 'provider-reported',
                final: true,
            },
        ]);
    });

    it('forwards a required directive verbatim to generateCloudToolCalls with no abort signal supplied', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: null,
        });
        const directive: HostedToolChoiceDirective = { mode: 'required', toolNames: ['muteTrack', 'soloTrack'] };

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                undefined,
                undefined,
                undefined,
                directive
            )
        ).resolves.toMatchObject({ status: 'complete' });

        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[4]).toStrictEqual(directive);
    });

    it('forwards a required directive verbatim to generateCloudToolCalls with an abort signal supplied', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: null,
        });
        const directive: HostedToolChoiceDirective = { mode: 'required', toolNames: ['muteTrack', 'soloTrack'] };
        const controller = new AbortController();

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                controller.signal,
                'mute the first track',
                undefined,
                undefined,
                undefined,
                directive
            )
        ).resolves.toMatchObject({ status: 'complete' });

        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[4]).toStrictEqual(directive);
    });

    it('sends the first user message and replays the hosted turns behind it', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            assistantItems: [{ type: 'function_call', call_id: 'provider-call' }],
            strictToolSchemas: true,
            usage: null,
        });
        const history: HostedTurnHistory = [
            {
                turn: 1,
                provider: 'openai',
                assistantItems: [{ type: 'reasoning', id: 'rs_1' }],
                calls: [{ id: 'query-1', name: 'project.query', arguments: {} }],
                receipts: [
                    {
                        schema: 'sourdaw.application-tool-receipt',
                        schemaVersion: 1,
                        callId: 'query-1',
                        toolName: 'project.query',
                        turn: 1,
                        status: 'success',
                        revision: 'revision-2',
                        data: { items: [] },
                        summary: 'Queried the project.',
                        warnings: [],
                        error: null,
                    },
                ],
            },
        ];
        const onProviderAttempt = vi.fn((_input: ProviderAttemptAdmission) => ({ status: 'admitted' as const }));

        const outcome = await generateToolPlanningOutcome(
            'system',
            'receipts folded into the prompt',
            toolSchemas,
            undefined,
            'mute the first track',
            undefined,
            undefined,
            onProviderAttempt,
            AUTO_TOOL_CHOICE,
            { firstUserMessage: 'mute the first track', history, budgetNote: 'Remaining budget: 2 turn(s).' }
        );

        expect(outcome).toMatchObject({ status: 'complete' });
        // The hosted turn sends the run's first message, never the receipt-folded text form.
        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[1]).toBe('mute the first track');
        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[6]).toMatchObject({
            history,
            budgetNote: 'Remaining budget: 2 turn(s).',
        });
        // The protocol record states the same exchange: the earlier turn and its receipts
        // stand between the first user message and the note that closes them.
        expect(onProviderAttempt.mock.calls[0]?.[0].request.messages).toEqual([
            { role: 'system', content: 'system' },
            { role: 'user', content: 'mute the first track' },
            { role: 'assistant', content: JSON.stringify(history[0]?.assistantItems) },
            { role: 'tool', content: JSON.stringify(history[0]?.receipts[0]) },
            { role: 'user', content: 'Remaining budget: 2 turn(s).' },
        ]);
    });

    it('reports the hosted turn the cloud plan produced so a later turn can replay it', async () => {
        mocks.backendChain.value = ['cloud'];
        const assistantItems = [
            { type: 'reasoning', id: 'rs_2' },
            { type: 'function_call', call_id: 'provider-call' },
        ];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            assistantItems,
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).resolves.toMatchObject(
            {
                status: 'complete',
                providerTurn: { provider: 'openai', assistantItems },
            }
        );
    });

    it('reports the hosted turn with no replayable items when the provider left a call unidentified', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            assistantItems: [{ type: 'function_call', call_id: 'provider-call' }],
            strictToolSchemas: true,
            usage: null,
        });

        // The turn is still reported, so its calls and receipts reach the next request; only the
        // items are withheld, because nothing in them carries the identifier the receipt answers.
        await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).resolves.toMatchObject(
            {
                status: 'complete',
                providerTurn: { provider: 'openai', assistantItems: null },
            }
        );
    });

    it('reports no hosted turn for a locally planned batch', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({
            status: 'complete',
            toolCalls: [{ name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
        });

        const outcome = await generateToolPlanningOutcome('system', 'mute the first track', toolSchemas);

        expect(outcome).toMatchObject({ status: 'complete' });
        expect(outcome.status === 'complete' ? outcome.providerTurn : 'unreached').toBeUndefined();
    });

    it('forwards the default auto directive to generateCloudToolCalls when no directive is supplied', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).resolves.toMatchObject(
            { status: 'complete' }
        );

        expect(mocks.generateCloudToolCalls.mock.calls[0]?.[4]).toStrictEqual(AUTO_TOOL_CHOICE);
    });

    it('admits a tool-call reply carrying null for an argument the source schema leaves optional', async () => {
        mocks.backendChain.value = ['cloud'];
        const addDeviceToolSchema: ToolSchema = {
            type: 'function',
            function: {
                name: 'addDevice',
                description: 'Add a device to the chain.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        deviceType: { type: 'string' },
                        afterDeviceId: { type: 'string' },
                    },
                    required: ['deviceType'],
                },
            },
        };
        // OpenAI's strict projection forces every optional property into `required` and
        // nullable, so a conforming reply carries an explicit `null` for `afterDeviceId`
        // even though the source schema (what `admitEvent` validates against) leaves it
        // optional and typed `string`. Without dropping it first, `admitEvent` rejects it.
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'addDevice', arguments: { deviceType: 'eq', afterDeviceId: null } }],
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'add an eq', [addDeviceToolSchema]);

        expect(outcome).toMatchObject({ status: 'complete' });
        expect(outcome.status === 'complete' ? outcome.toolCalls : []).toEqual([
            { id: 'provider-call', name: 'addDevice', arguments: { deviceType: 'eq' } },
        ]);
    });

    it('still rejects a null value on an argument the source schema requires', async () => {
        mocks.backendChain.value = ['cloud'];
        const addDeviceToolSchema: ToolSchema = {
            type: 'function',
            function: {
                name: 'addDevice',
                description: 'Add a device to the chain.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        deviceType: { type: 'string' },
                        afterDeviceId: { type: 'string' },
                    },
                    required: ['deviceType'],
                },
            },
        };
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'addDevice', arguments: { deviceType: null } }],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(generateToolPlanningOutcome('system', 'add an eq', [addDeviceToolSchema])).rejects.toThrow(
            'The model provider request failed.'
        );
    });

    it('admits a tool-call reply carrying null for an argument a nested items object leaves optional', async () => {
        mocks.backendChain.value = ['cloud'];
        const batchProposeToolSchema: ToolSchema = {
            type: 'function',
            function: {
                name: 'command.batch.propose',
                description: 'Propose a batch of commands.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        items: {
                            type: 'array',
                            items: {
                                type: 'object',
                                additionalProperties: false,
                                properties: {
                                    id: { type: 'string' },
                                    dependsOn: { type: 'array', items: { type: 'string' } },
                                },
                                required: ['id'],
                            },
                        },
                    },
                    required: ['items'],
                },
            },
        };
        // OpenAI's strict projection applies at every nesting depth: `dependsOn` inside each
        // `items` object comes back forced into that object's `required` list and nullable,
        // even though the source item schema leaves it optional.
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'provider-call',
                    name: 'command.batch.propose',
                    arguments: { items: [{ id: 'a', dependsOn: null }] },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'propose a batch', [batchProposeToolSchema]);

        expect(outcome).toMatchObject({ status: 'complete' });
        expect(outcome.status === 'complete' ? outcome.toolCalls : []).toEqual([
            { id: 'provider-call', name: 'command.batch.propose', arguments: { items: [{ id: 'a' }] } },
        ]);
    });

    it('still rejects a null value on a nested items property the item schema requires', async () => {
        mocks.backendChain.value = ['cloud'];
        const batchProposeToolSchema: ToolSchema = {
            type: 'function',
            function: {
                name: 'command.batch.propose',
                description: 'Propose a batch of commands.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        items: {
                            type: 'array',
                            items: {
                                type: 'object',
                                additionalProperties: false,
                                properties: {
                                    id: { type: 'string' },
                                    dependsOn: { type: 'array', items: { type: 'string' } },
                                },
                                required: ['id', 'dependsOn'],
                            },
                        },
                    },
                    required: ['items'],
                },
            },
        };
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [
                {
                    id: 'provider-call',
                    name: 'command.batch.propose',
                    arguments: { items: [{ id: 'a', dependsOn: null }] },
                },
            ],
            strictToolSchemas: true,
            usage: null,
        });

        await expect(
            generateToolPlanningOutcome('system', 'propose a batch', [batchProposeToolSchema])
        ).rejects.toThrow('The model provider request failed.');
    });

    it('admits the compiled request with the single-sourced output budget and wires it to the provider call', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: null,
        });
        const onProviderAttempt = vi.fn((_input: ProviderAttemptAdmission) => ({ status: 'admitted' as const }));

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                undefined,
                undefined,
                onProviderAttempt
            )
        ).resolves.toMatchObject({ status: 'complete' });

        expect(onProviderAttempt).toHaveBeenCalledOnce();
        const admission = onProviderAttempt.mock.calls[0]?.[0];
        expect(admission?.request.limits).toEqual({ maxOutputTokens: TOOL_PLAN_MAX_OUTPUT_TOKENS });
        expect(admission?.request.budget).toEqual({
            maxInputTokens: 32_768,
            maxOutputTokens: TOOL_PLAN_MAX_OUTPUT_TOKENS,
            maxTotalTokens: 32_768 + TOOL_PLAN_MAX_OUTPUT_TOKENS,
        });
        expect(admission?.estimate.outputTokenCeiling).toBe(TOOL_PLAN_MAX_OUTPUT_TOKENS);

        // The wire request must derive `max_tokens` from what was admitted above, not from a
        // constant of its own — otherwise the two are free to drift apart.
        expect(mocks.generateCloudToolCalls).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.anything(),
            TOOL_PLAN_MAX_OUTPUT_TOKENS,
            expect.anything(),
            undefined,
            undefined
        );
    });

    it('admits the compiled request with the configured model output ceiling', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [{ id: 'provider-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            strictToolSchemas: true,
            usage: null,
        });
        expect(configureAgentResourceLimits({ maxModelOutputTokens: 1_024 })).toMatchObject({ status: 'configured' });
        const onProviderAttempt = vi.fn((_input: ProviderAttemptAdmission) => ({ status: 'admitted' as const }));

        await expect(
            generateToolPlanningOutcome(
                'system',
                'mute the first track',
                toolSchemas,
                undefined,
                'mute the first track',
                undefined,
                undefined,
                onProviderAttempt
            )
        ).resolves.toMatchObject({ status: 'complete' });

        const admission = onProviderAttempt.mock.calls[0]?.[0];
        expect(admission?.request.limits).toEqual({ maxOutputTokens: 1_024 });
        expect(admission?.request.budget).toEqual({
            maxInputTokens: 32_768,
            maxOutputTokens: 1_024,
            maxTotalTokens: 32_768 + 1_024,
        });
        expect(mocks.generateCloudToolCalls).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.anything(),
            1_024,
            expect.anything(),
            undefined,
            undefined
        );
    });

    it('initializes and dispatches WebLLM through the same normalized outcome', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.isWebLlmLoaded.mockReturnValue(false);
        mocks.initWebLlmEngine.mockResolvedValue(undefined);
        mocks.generateWebLlmToolCalls.mockResolvedValue({
            status: 'complete',
            toolCalls: [{ id: 'browser-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
        });

        await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).resolves.toMatchObject(
            {
                status: 'complete',
                toolCalls: [{ id: 'browser-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            }
        );
        expect(mocks.initWebLlmEngine).toHaveBeenCalledOnce();
        expect(mocks.generateWebLlmToolCalls).toHaveBeenCalledOnce();
        expect(mocks.generateWebLlmToolCalls).toHaveBeenCalledWith(
            expect.any(String),
            'mute the first track',
            expect.any(Array),
            8192,
            undefined,
            expect.any(Number)
        );
        expect(mocks.llmStatusSet).toHaveBeenLastCalledWith({
            state: 'ready',
            backend: 'webllm',
            modelId: DEFAULT_WEBLLM_MODEL_ID,
        });
    });

    it('passes admitted maxOutputTokens limit to WebLLM tool calls', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({
            status: 'complete',
            toolCalls: [],
        });

        await generateToolPlanningOutcome('system', 'mute the first track', toolSchemas);

        const advertised = (mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? []) as ToolSchema[];
        const promptTokens =
            estimateConservativePromptTokens(serializeWebLlmToolPlanningPrompt('system', advertised)) +
            estimateConservativePromptTokens('mute the first track') +
            LOCAL_PLANNING_TEMPLATE_OVERHEAD_TOKENS;
        expect(mocks.generateWebLlmToolCalls).toHaveBeenCalledWith(
            expect.any(String),
            'mute the first track',
            expect.any(Array),
            Math.min(8192, getWebLlmContextWindowSize() - promptTokens),
            undefined,
            promptTokens
        );
    });

    it('sends WebLLM the local message and every hosted backend the hosted one', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });

        await generateToolPlanningOutcome(
            'system',
            'hosted message',
            toolSchemas,
            undefined,
            'mute the first track',
            undefined,
            undefined,
            undefined,
            AUTO_TOOL_CHOICE,
            undefined,
            'local message'
        );

        expect(mocks.generateWebLlmToolCalls.mock.calls[0]?.[1]).toBe('local message');
    });

    it('keeps the five application tools available to WebLLM under budget selection pressure', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });
        // 120 competing tools whose names and descriptions match the "plan a command" prompt.
        // Decline is excluded because it scores 101 against 102 for each competitor; last position
        // is only the tiebreak backstop, and decline cannot reach it when not mandatory.
        const competingTools = Array.from({ length: 120 }, (_, index) =>
            toolSchema(`planAction${String(index)}`, 'plan a command')
        );
        const schemas = [
            toolSchema('project.query'),
            toolSchema('command.batch.propose'),
            toolSchema('agent.command-index.search'),
            toolSchema('agent.catalog.discover'),
            ...competingTools,
            toolSchema('command.batch.decline'),
        ];

        await expect(generateToolPlanningOutcome('system', 'plan a command', schemas)).resolves.toMatchObject({
            status: 'complete',
        });

        const advertisedTools = mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? [];
        // Spare ceiling capacity does not create more optional slots.
        expect(advertisedTools).toHaveLength(5 + 1);
        expect(advertisedTools.length).toBeLessThanOrEqual(WEBLLM_TOOL_BUDGET);
        expect(advertisedTools.map((tool: ToolSchema) => tool.function.name)).toEqual(
            expect.arrayContaining([
                'project.query',
                'command.batch.propose',
                'command.batch.decline',
                'agent.command-index.search',
                'agent.catalog.discover',
            ])
        );
    });

    it('keeps the creative interpretation tool available to WebLLM under budget selection pressure', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });
        // Production appends the creative interpretation schema last, behind far more action tools
        // than the browser cap admits, so only application-tool standing keeps it advertised.
        const competingTools = Array.from({ length: 120 }, (_, index) =>
            toolSchema(`planAction${String(index)}`, 'plan a command')
        );
        const schemas = [
            toolSchema('project.query'),
            toolSchema('command.batch.propose'),
            toolSchema('command.batch.decline'),
            toolSchema('answer.respond'),
            toolSchema('agent.command-index.search'),
            toolSchema('agent.catalog.discover'),
            ...competingTools,
            jointInterpretationSchema(),
        ];

        await expect(generateToolPlanningOutcome('system', 'plan a command', schemas)).resolves.toMatchObject({
            status: 'complete',
        });

        const advertisedTools = mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? [];
        expect(advertisedTools).toHaveLength(8);
        expect(advertisedTools.map((tool: ToolSchema) => tool.function.name)).toContain(
            CREATIVE_INTERPRETATION_TOOL_NAME
        );
    });

    it('advertises the production planning contract to WebLLM within the tool budget', async () => {
        mocks.backendChain.value = ['webllm'];
        mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });

        // The list production sends: the planning contract plus every workflow action tool.
        const planningContract = getPlanningProviderSchemaContract().schemas;
        const schemas = getPlanningProviderToolSchemas();

        // The list production sends must carry exactly the planning contract plus every workflow action tool, and this holds across catalog growth.
        // The reference comparison is offered only while the user has a reference loaded, and none is
        // loaded here; the brief only to a chat request that asks for it, which this is not.
        expect(new Set(schemas.map((tool) => tool.function.name))).toEqual(
            new Set([
                ...planningContract
                    .map((tool) => tool.function.name)
                    .filter(
                        (name) => name !== ANALYSIS_COMPARE_REFERENCE_TOOL_NAME && name !== BRIEF_COMPILE_TOOL_NAME
                    ),
                ...WORKFLOW_ACTION_TOOL_NAMES,
            ])
        );

        // Production appends the creative interpretation schema to that list on every run.
        const productionSchemas = [...schemas, jointInterpretationSchema()];

        // A kept workflow capability makes the request workflow-shaped, the offer the budget is the
        // ceiling for.
        await expect(
            generateToolPlanningOutcome(
                'system',
                'plan a command',
                productionSchemas,
                undefined,
                'plan a command',
                undefined,
                undefined,
                undefined,
                AUTO_TOOL_CHOICE,
                undefined,
                'plan a command',
                { keptCapabilityIds: ['drum-routing'] }
            )
        ).resolves.toMatchObject({
            status: 'complete',
        });

        const advertisedTools = mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? [];
        const advertisedNames = advertisedTools.map((tool: ToolSchema) => tool.function.name);
        const webProposal = advertisedTools.find((tool: ToolSchema) => tool.function.name === 'command.batch.propose');
        expect(webProposal?.function.parameters).toHaveProperty(
            ['properties', 'commands', 'items', 'properties', 'arguments', 'type'],
            'object'
        );

        // The mandatory set (workflow selector, the application tools including the five planning
        // tools #4371 made mandatory, every workflow action tool) leaves one free slot under the
        // WebLLM budget, and it goes to the first non-mandatory catalog tool.
        expect(advertisedNames).toHaveLength(35);
        expect(new Set(advertisedNames)).toEqual(
            new Set([
                'selectWorkflowCapability',
                'project.query',
                'agent.catalog.discover',
                'agent.command-index.search',
                'command.batch.propose',
                'command.batch.decline',
                'answer.respond',
                'analysis.measure',
                'recipe.discover',
                'recipe.expand',
                'device.factory-manifest.read',
                'transform.compile',
                'removeTrack',
                'muteTrack',
                'soloTrack',
                'setTrackGain',
                'setTrackPan',
                'addDevice',
                'setDeviceParameter',
                'removeDevice',
                'arpeggiate',
                'createBus',
                'addSend',
                'setTrackOutput',
                'addSidechainRoute',
                'removeSidechainRoute',
                'importStemSet',
                'removeShortMidiOverlaps',
                'createDrumPreviewBranches',
                'copyMidiArticulations',
                'addAdjustmentRegion',
                'automateParameterRange',
                'renderProjectSections',
                CREATIVE_INTERPRETATION_TOOL_NAME,
                'project.discover',
            ])
        );
        // The free slot goes to the first non-mandatory catalog tool; agent.capabilities is not it.
        expect(advertisedNames).not.toContain('agent.capabilities');
    });

    it('shows the provider the registry-bounded schema for the automation range tool and none of the retired ones', () => {
        const schemas = getPlanningProviderToolSchemas();

        // ADR 0042: the provider-visible schema must state the bounds the application enforces,
        // carried by the executableAppActionRegistry definitions, not a parallel unbounded copy.
        const rangeSchema = schemas.find((tool) => tool.function.name === 'automateParameterRange');
        expect(rangeSchema).toEqual(
            getExecutableAppActionToolSchemas().find((tool) => tool.function.name === 'automateParameterRange')
        );
        expect(rangeSchema?.function.parameters.required).toEqual(
            expect.arrayContaining(['trackId', 'parameterId', 'range'])
        );
        expect(
            schemas.filter((tool) =>
                ['automateTrackGainRange', 'automateSendRange', 'automateSendRanges'].includes(tool.function.name)
            )
        ).toEqual([]);
    });

    it.each([
        'add an eq device to the vocals',
        'find a warm reverb preset for the vocal and load it',
        'show the command history',
        'the bass is muddy, clean it up',
        'compile a transform for each selected MIDI clip',
    ])(
        'always advertises recipe.discover, recipe.expand, analysis.measure and transform.compile to WebLLM for "%s"',
        async (prompt) => {
            mocks.backendChain.value = ['webllm'];
            mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });

            const schemas = getPlanningProviderToolSchemas();
            const productionSchemas = [...schemas, jointInterpretationSchema()];

            await expect(generateToolPlanningOutcome('system', prompt, productionSchemas)).resolves.toMatchObject({
                status: 'complete',
            });

            const advertisedTools = mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? [];
            const advertisedNames = advertisedTools.map((tool: ToolSchema) => tool.function.name);

            // These tools are mandatory (#4371), so they ride every prompt, and the budget still leaves
            // the one prompt-selected slot, which keeps project.discover for these prompts. No workflow
            // capability grounds these requests, so no workflow action tool is offered and the brief is not
            // offered: the selector, the nine planning tools, command-index search, catalog discovery and the
            // interpretation tool, plus the one slot.
            expect(advertisedNames).toHaveLength(MANDATORY_PLANNING_TOOL_NAMES.length + 5);
            for (const workflowActionToolName of WORKFLOW_ACTION_TOOL_NAMES) {
                expect(advertisedNames).not.toContain(workflowActionToolName);
            }
            expect(advertisedNames).toContain(PROJECT_DISCOVERY_TOOL_NAME);
            expect(advertisedNames).toContain(RECIPE_DISCOVERY_TOOL_NAME);
            expect(advertisedNames).toContain(RECIPE_EXPANSION_TOOL_NAME);
            expect(advertisedNames).toContain(ANALYSIS_MEASURE_TOOL_NAME);
            expect(advertisedNames).toContain(AGENT_DEVICE_MANIFEST_TOOL_NAME);
            expect(advertisedNames).toContain('transform.compile');
        }
    );

    // Red when the WebLLM list stops excluding the reference comparison, or the hosted list stops carrying it while loaded.
    it('never advertises analysis.compareReference to WebLLM with a reference loaded, and advertises it to a hosted backend', async () => {
        agentReferenceStore.set({
            reference: {
                referenceId: 'reference-test',
                name: 'reference.wav',
                contentAddress: 'content-address',
                measurements: {},
                sampleRate: 48_000,
                frameCount: 48_000,
                channelCount: 2,
                durationSeconds: 1,
            },
            loadEpoch: 1,
        });
        try {
            const prompt = 'compare my mix to the reference track I loaded';
            const productionSchemas = [...getPlanningProviderToolSchemas(), jointInterpretationSchema()];

            mocks.backendChain.value = ['webllm'];
            mocks.generateWebLlmToolCalls.mockResolvedValue({ status: 'complete', toolCalls: [] });
            await generateToolPlanningOutcome('system', prompt, productionSchemas);
            const localNames = (mocks.generateWebLlmToolCalls.mock.calls[0]?.[2] ?? []).map(
                (tool: ToolSchema) => tool.function.name
            );
            expect(localNames).not.toContain(ANALYSIS_COMPARE_REFERENCE_TOOL_NAME);

            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls.mockResolvedValue({
                providerRequestId: null,
                calls: [],
                strictToolSchemas: false,
                usage: null,
            });
            await generateToolPlanningOutcome('system', prompt, productionSchemas);
            const hostedNames = (mocks.generateCloudToolCalls.mock.calls[0]?.[2] ?? []).map(
                (tool: ToolSchema) => tool.function.name
            );
            expect(hostedNames).toContain(ANALYSIS_COMPARE_REFERENCE_TOOL_NAME);
        } finally {
            agentReferenceStore.set({ reference: null, loadEpoch: 0 });
        }
    });

    it('still advertises recipe.discover, recipe.expand and analysis.measure to a hosted cloud backend', async () => {
        mocks.backendChain.value = ['cloud'];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls: [],
            strictToolSchemas: false,
            usage: null,
        });

        const schemas = getPlanningProviderToolSchemas();
        const productionSchemas = [...schemas, jointInterpretationSchema()];

        await expect(
            generateToolPlanningOutcome(
                'system',
                'find a warm reverb preset for the vocal and load it',
                productionSchemas
            )
        ).resolves.toMatchObject({ status: 'complete' });

        const sentTools = mocks.generateCloudToolCalls.mock.calls[0]?.[2] ?? [];
        const sentNames = sentTools.map((tool: ToolSchema) => tool.function.name);
        expect(sentNames).toContain(RECIPE_DISCOVERY_TOOL_NAME);
        expect(sentNames).toContain(RECIPE_EXPANSION_TOOL_NAME);
        expect(sentNames).toContain(ANALYSIS_MEASURE_TOOL_NAME);
        expect(sentNames).toContain('transform.compile');
        expect(
            sentTools.find((tool: ToolSchema) => tool.function.name === 'transform.compile')?.function.parameters
        ).toMatchObject({
            properties: {
                document: { type: 'string', description: expect.stringContaining('Valid complete document JSON text') },
            },
        });
    });

    describe('the answering status each chain attempt publishes', () => {
        const generatingStatuses = () =>
            mocks.llmStatusSet.mock.calls
                .map(([status]: [{ state: string }]) => status)
                .filter((status) => status.state === 'generating');

        afterEach(async () => {
            await cloudSession.clear();
            aiBackendPreferenceStore.set('auto');
            capabilityStore.set({ phase: 'idle' });
        });

        // Red when the status is published once before the chain instead of per attempt.
        it('republishes the answering backend when the hosted attempt falls through to the local model', async () => {
            mocks.backendChain.value = ['cloud', 'webllm'];
            mocks.generateCloudToolCalls.mockRejectedValue(new Error('The hosted endpoint is unreachable.'));
            mocks.generateWebLlmToolCalls.mockResolvedValue({
                status: 'complete',
                toolCalls: [{ id: 'browser-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            });

            await expect(
                generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)
            ).resolves.toMatchObject({ status: 'complete' });

            expect(generatingStatuses()).toEqual([
                { state: 'generating', backend: 'cloud', provider: 'openai', modelId: 'hosted-model' },
                { state: 'generating', backend: 'webllm', modelId: getActiveModelId() },
            ]);
        });

        // Red when automatic routing lets a configured hosted provider answer after the local model fails.
        it('publishes only the local model under automatic routing with a hosted provider configured', async () => {
            mocks.routedBackendChain.value = true;
            aiBackendPreferenceStore.set('auto');
            capabilityStore.set({ phase: 'done', report: supportedWebGpuReport });
            await cloudSession.replace_runtime(compatibleRuntime);
            mocks.generateWebLlmToolCalls.mockRejectedValue(new Error('The local engine stopped.'));

            // The failure reaches the caller as the provider-neutral model failure.
            await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).rejects.toThrow(
                'The model provider request failed.'
            );

            expect(generatingStatuses()).toEqual([
                { state: 'generating', backend: 'webllm', modelId: getActiveModelId() },
            ]);
            expect(mocks.generateCloudToolCalls).not.toHaveBeenCalled();
        });

        // Red when the chain replaces the download-required error with a generic provider failure.
        it('keeps the download-required error when the local model is the only backend', async () => {
            mocks.backendChain.value = ['webllm'];
            mocks.generateWebLlmToolCalls.mockRejectedValue(
                new LocalModelDownloadRequiredError('Explicit model-download consent is required.')
            );

            await expect(
                generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)
            ).rejects.toBeInstanceOf(LocalModelDownloadRequiredError);
        });

        // Red when the badge shows the generic provider failure instead of the remedy.
        it('settles the answering status to the remedy when the local model needs a download', async () => {
            mocks.backendChain.value = ['webllm'];
            mocks.generateWebLlmToolCalls.mockRejectedValue(
                new LocalModelDownloadRequiredError('Explicit model-download consent is required.')
            );

            await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).rejects.toThrow();

            expect(mocks.llmStatusSet).toHaveBeenLastCalledWith({
                state: 'error',
                message: describeNoAiBackendRemedy(),
            });
        });

        // Red when the typed error ends the chain instead of falling through to the next backend.
        it('lets a hosted backend answer after the local model needs a download', async () => {
            mocks.backendChain.value = ['webllm', 'cloud'];
            mocks.generateWebLlmToolCalls.mockRejectedValue(
                new LocalModelDownloadRequiredError('Explicit model-download consent is required.')
            );
            mocks.generateCloudToolCalls.mockResolvedValue({
                providerRequestId: null,
                calls: [{ id: 'hosted-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
                strictToolSchemas: false,
                usage: null,
            });

            await expect(
                generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)
            ).resolves.toMatchObject({ status: 'complete' });

            expect(mocks.generateCloudToolCalls).toHaveBeenCalledOnce();
            expect(mocks.llmStatusSet).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'error' }));
        });

        // Red when a refused attempt leaves the badge naming a model with nothing running.
        it.each([
            {
                label: 'its compiled request is unavailable',
                spoiled: 'unavailable' as const,
                reason: 'The provider does not support tool calls.',
            },
            {
                label: 'its request is missing required messages',
                spoiled: 'missing-user-message' as const,
                reason: 'The model provider request is missing required messages.',
            },
        ])('settles the answering status when an attempt is refused because $label', async ({ spoiled, reason }) => {
            mocks.backendChain.value = ['webllm'];
            mocks.spoiledRequest.value = spoiled;

            await expect(generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)).resolves.toEqual({
                status: 'rejected',
                reason,
            });

            expect(generatingStatuses()).toEqual([
                { state: 'generating', backend: 'webllm', modelId: getActiveModelId() },
            ]);
            expect(mocks.llmStatusSet).toHaveBeenLastCalledWith({
                state: 'ready',
                backend: 'webllm',
                modelId: getActiveModelId(),
            });
            expect(mocks.generateWebLlmToolCalls).not.toHaveBeenCalled();
        });

        // Red when a refusal before the local engine loaded drops the status the turn started from.
        it('restores the previous status when an attempt is refused before the local engine loaded', async () => {
            const previous = { state: 'error', message: 'The last request failed.' };
            mocks.llmStatus.value = previous;
            mocks.isWebLlmLoaded.mockReturnValue(false);
            mocks.backendChain.value = ['webllm'];
            mocks.spoiledRequest.value = 'unavailable';

            await expect(
                generateToolPlanningOutcome('system', 'mute the first track', toolSchemas)
            ).resolves.toMatchObject({ status: 'rejected' });

            expect(mocks.llmStatusSet).toHaveBeenLastCalledWith(previous);
        });

        // Red when an admission refusal before the local engine loaded settles the turn to ready with no engine.
        it('restores the previous status when admission refuses a local attempt before the engine loaded', async () => {
            const previous = { state: 'error', message: 'Error: WebLLM worker failed' };
            mocks.llmStatus.value = previous;
            mocks.isWebLlmLoaded.mockReturnValue(false);
            mocks.backendChain.value = ['webllm'];
            const onProviderAttempt = vi.fn((_input: ProviderAttemptAdmission) => ({
                status: 'rejected' as const,
                reason: 'The turn budget is exhausted.',
            }));

            await expect(
                generateToolPlanningOutcome(
                    'system',
                    'mute the first track',
                    toolSchemas,
                    undefined,
                    'mute the first track',
                    undefined,
                    undefined,
                    onProviderAttempt
                )
            ).resolves.toEqual({ status: 'rejected', reason: 'The turn budget is exhausted.' });

            expect(onProviderAttempt).toHaveBeenCalledOnce();
            expect(mocks.generateWebLlmToolCalls).not.toHaveBeenCalled();
            expect(mocks.llmStatusSet).toHaveBeenLastCalledWith(previous);
            expect(mocks.llmStatusSet).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'ready' }));
        });

        describe('across two overlapping turns', () => {
            const hostedAnswering = {
                state: 'generating',
                backend: 'cloud',
                provider: 'openai',
                modelId: 'hosted-model',
            };
            const localAnswering = { state: 'generating', backend: 'webllm', modelId: getActiveModelId() };
            const completePlan = {
                status: 'complete',
                toolCalls: [{ id: 'call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            };

            beforeEach(() => {
                answeringStatus.clear();
                // The store holds what was last published, as the real store does.
                mocks.llmStatusSet.mockImplementation((status) => {
                    mocks.llmStatus.value = status;
                });
            });

            afterEach(() => {
                mocks.llmStatusSet.mockReset();
                answeringStatus.clear();
            });

            /** Turn A plans on the hosted model, then turn B on the local model while A still answers. */
            async function startOverlappingTurns(bSignal?: AbortSignal) {
                const hostedReply = Promise.withResolvers<unknown>();
                const localReply = Promise.withResolvers<unknown>();
                mocks.generateCloudToolCalls.mockReturnValueOnce(hostedReply.promise);
                mocks.generateWebLlmToolCalls.mockReturnValueOnce(localReply.promise);
                mocks.backendChain.value = ['cloud'];
                const turnA = generateToolPlanningOutcome('system', 'mute the first track', toolSchemas);
                await vi.waitFor(() => expect(mocks.generateCloudToolCalls).toHaveBeenCalledOnce());
                mocks.backendChain.value = ['webllm'];
                const turnB = generateToolPlanningOutcome('system', 'mute the first track', toolSchemas, bSignal);
                await vi.waitFor(() => expect(mocks.generateWebLlmToolCalls).toHaveBeenCalledOnce());
                expect(mocks.llmStatus.value).toEqual(localAnswering);
                return {
                    finishA: async () => {
                        hostedReply.resolve({
                            providerRequestId: null,
                            calls: completePlan.toolCalls,
                            strictToolSchemas: false,
                            usage: null,
                        });
                        await expect(turnA).resolves.toMatchObject({ status: 'complete' });
                    },
                    finishB: async () => {
                        localReply.resolve(completePlan);
                        await expect(turnB).resolves.toMatchObject({ status: 'complete' });
                    },
                    turnB,
                };
            }

            // Red when a stopped turn restores the generating status it saw when it started.
            it('settles to the engine status when the last turn is stopped after the other finished', async () => {
                const controller = new AbortController();
                const turns = await startOverlappingTurns(controller.signal);

                await turns.finishA();
                controller.abort();
                await expect(turns.turnB).rejects.toMatchObject({ name: 'AbortError' });

                expect(mocks.llmStatus.value).toEqual({ state: 'ready', backend: 'cloud', modelId: 'hosted-model' });
            });

            it('keeps the other answering turn named when one turn is stopped', async () => {
                const controller = new AbortController();
                const turns = await startOverlappingTurns(controller.signal);

                controller.abort();
                await expect(turns.turnB).rejects.toMatchObject({ name: 'AbortError' });
                expect(mocks.llmStatus.value).toEqual(hostedAnswering);

                await turns.finishA();
                expect(mocks.llmStatus.value).toEqual({ state: 'ready', backend: 'cloud', modelId: 'hosted-model' });
            });

            // Red when a finishing turn publishes ready over a turn still answering.
            it('keeps the newest answering turn named when an earlier turn finishes', async () => {
                const turns = await startOverlappingTurns();

                await turns.finishA();
                expect(mocks.llmStatus.value).toEqual(localAnswering);

                await turns.finishB();
                expect(mocks.llmStatus.value).toEqual({
                    state: 'ready',
                    backend: 'webllm',
                    modelId: getActiveModelId(),
                });
            });
        });
    });

    it.each(['disclosure-publication', 'provider-start'] as const)(
        'terminalizes an admitted pre-session %s failure before falling back',
        async (failurePoint) => {
            mocks.backendChain.value = ['cloud', 'webllm'];
            mocks.failRemoteDisclosure.value = failurePoint === 'disclosure-publication';
            mocks.providerStartFailure.value = failurePoint === 'provider-start' ? 'openai' : null;
            mocks.generateWebLlmToolCalls.mockResolvedValue({
                status: 'complete',
                toolCalls: [{ id: 'browser-call', name: 'muteTrack', arguments: { trackId: 'track-1', muted: true } }],
            });
            const onProviderAttempt = vi.fn(() => ({ status: 'admitted' as const }));
            const onProviderResult = vi.fn();

            await expect(
                generateToolPlanningOutcome(
                    'system',
                    'mute the first track',
                    toolSchemas,
                    undefined,
                    'mute the first track',
                    onProviderResult,
                    { runId: 'run-1', requestId: 'request-1', cancellationGeneration: 0 },
                    onProviderAttempt
                )
            ).resolves.toMatchObject({ status: 'complete' });

            expect(onProviderAttempt).toHaveBeenCalledTimes(2);
            expect(onProviderResult).toHaveBeenCalledTimes(2);
            expect(onProviderResult.mock.calls[0]?.[0]).toMatchObject({
                provider: 'openai',
                status: 'failed',
                usage: { provenance: 'unavailable' },
                failure: { code: 'provider-attempt-failed', retryable: true },
            });
            expect(onProviderResult.mock.calls[1]?.[0]).toMatchObject({
                provider: 'webllm',
                status: 'complete',
            });
        }
    );

    it.each([
        {
            status: 401,
            messageFragment: 'API key',
            retryable: false,
        },
        {
            status: 429,
            messageFragment: 'rate limited',
            retryable: true,
        },
    ] as const)(
        'surfaces hosted HTTP $status on cloud tool-planning failure',
        async ({ status, messageFragment, retryable }) => {
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls.mockRejectedValue(
                new HostedAiHttpStatusError(status, `Hosted AI tool request failed with status ${String(status)}`)
            );

            const error = await generateToolPlanningOutcome('system', 'mute the first track', toolSchemas).catch(
                (error: unknown) => error
            );

            expect(isModelProviderFailureError(error)).toBe(true);
            if (!isModelProviderFailureError(error)) {
                return;
            }
            expect(error.message).toContain(`HTTP ${String(status)}`);
            expect(error.message).toContain(messageFragment);
            expect(error.message).not.toBe('The model provider request failed.');
            expect(error.retryable).toBe(retryable);
            expect(error.code).toBe(`hosted-http-${String(status)}`);
            expect(mocks.logger.warn).toHaveBeenCalledWith(
                expect.stringContaining(`[AI Engine] Backend "cloud" failed:`)
            );
            expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining(`HTTP ${String(status)}`));
        }
    );

    it('snapshots hosted HTTP status once so spoofed getters cannot leak secrets into safeMessage', async () => {
        mocks.backendChain.value = ['cloud'];
        let statusReadCount = 0;
        const spoofedError = new Error('ignored');
        spoofedError.name = 'HostedAiHttpStatusError';
        Object.defineProperty(spoofedError, 'status', {
            get() {
                statusReadCount += 1;
                return statusReadCount === 1 ? 401 : 'key=sk-secret';
            },
            configurable: true,
        });
        mocks.generateCloudToolCalls.mockRejectedValue(spoofedError);

        const error = await generateToolPlanningOutcome('system', 'mute the first track', toolSchemas).catch(
            (error: unknown) => error
        );

        expect(isModelProviderFailureError(error)).toBe(true);
        if (!isModelProviderFailureError(error)) {
            return;
        }
        expect(error.message).toContain('HTTP 401');
        expect(error.message).not.toContain('sk-secret');
        expect(error.code).toBe('hosted-http-401');
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.not.stringContaining('sk-secret'));
    });

    describe('device.factory-manifest.read strict-null page arguments', () => {
        // OpenAI's strict function calling sends every optional property explicitly, so a
        // conforming reply carries a literal `null` for `page.cursor`/`page.limit` rather than
        // omitting them. These rows drive a manifest read through the real
        // `runApplicationOwnedToolLoop` + `generateToolPlanningOutcome` route, backed by the real
        // `getPlanningProviderToolSchemas()` schema and only the provider request
        // (`generateCloudToolCalls`) and provider-info (`getCloudProviderInfo`) boundaries mocked,
        // so the real `admissibleToolCallArguments`/`admissibleSchemaValue` null-stripping in
        // inference.ts is what the loop's paging admission actually sees.
        function requestManifestTurn({
            receiptContext,
            directive,
            history,
            budgetNote,
        }: {
            receiptContext: string | null;
            directive: HostedToolChoiceDirective;
            history: HostedTurnHistory;
            budgetNote: string;
        }) {
            const message = receiptContext ?? 'Read the device manifest.';
            return generateToolPlanningOutcome(
                'system',
                message,
                getPlanningProviderToolSchemas(),
                undefined,
                message,
                undefined,
                undefined,
                undefined,
                directive,
                { firstUserMessage: 'Read the device manifest.', history, budgetNote }
            );
        }

        it('pages a device manifest across two turns through the real strict-null admission route', async () => {
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls
                .mockResolvedValueOnce({
                    providerRequestId: null,
                    calls: [
                        {
                            id: 'manifest-page-1',
                            name: AGENT_DEVICE_MANIFEST_TOOL_NAME,
                            arguments: { types: ['crust'], page: { cursor: null, limit: 4 } },
                        },
                    ],
                    strictToolSchemas: true,
                    usage: null,
                })
                .mockResolvedValueOnce({ providerRequestId: null, calls: [], strictToolSchemas: true, usage: null });

            const firstResult = await runApplicationOwnedToolLoop({
                loopId: 'loop-strict-null-manifest-page-1',
                terminalToolNames: new Set(['command.batch.propose']),
                requestTurn: requestManifestTurn,
            });

            const firstReceipt = firstResult.receipts.find((receipt) => receipt.callId === 'manifest-page-1');
            expect(firstReceipt).toMatchObject({
                status: 'success',
                data: { page: { offset: 0, limit: 4 }, nextCursor: expect.any(String) },
            });
            if (!firstReceipt) {
                throw new Error('Expected a receipt for manifest-page-1.');
            }
            const nextCursor = (firstReceipt.data as { nextCursor: string }).nextCursor;

            mocks.generateCloudToolCalls
                .mockResolvedValueOnce({
                    providerRequestId: null,
                    calls: [
                        {
                            id: 'manifest-page-2',
                            name: AGENT_DEVICE_MANIFEST_TOOL_NAME,
                            arguments: { types: ['crust'], page: { cursor: nextCursor, limit: null } },
                        },
                    ],
                    strictToolSchemas: true,
                    usage: null,
                })
                .mockResolvedValueOnce({ providerRequestId: null, calls: [], strictToolSchemas: true, usage: null });

            const secondResult = await runApplicationOwnedToolLoop({
                loopId: 'loop-strict-null-manifest-page-2',
                terminalToolNames: new Set(['command.batch.propose']),
                requestTurn: requestManifestTurn,
            });

            const secondReceipt = secondResult.receipts.find((receipt) => receipt.callId === 'manifest-page-2');
            expect(secondReceipt).toMatchObject({ status: 'success', data: { page: { offset: 4, limit: 8 } } });
        });

        it('reads two small device types unpaged when a strict-null page argument is stripped to absent', async () => {
            mocks.backendChain.value = ['cloud'];
            mocks.generateCloudToolCalls
                .mockResolvedValueOnce({
                    providerRequestId: null,
                    calls: [
                        {
                            id: 'manifest-unpaged',
                            name: AGENT_DEVICE_MANIFEST_TOOL_NAME,
                            arguments: { types: ['builtin-distortion', 'builtin-gain'], page: null },
                        },
                    ],
                    strictToolSchemas: true,
                    usage: null,
                })
                .mockResolvedValueOnce({ providerRequestId: null, calls: [], strictToolSchemas: true, usage: null });

            const result = await runApplicationOwnedToolLoop({
                loopId: 'loop-strict-null-manifest-unpaged',
                terminalToolNames: new Set(['command.batch.propose']),
                requestTurn: requestManifestTurn,
            });

            const receipt = result.receipts.find((entry) => entry.callId === 'manifest-unpaged');
            expect(receipt).toMatchObject({ status: 'success' });
            if (!receipt) {
                throw new Error('Expected a receipt for manifest-unpaged.');
            }
            const devices = (receipt.data as { devices: readonly { type: string }[] }).devices;
            expect(devices.map((device) => device.type)).toEqual(
                expect.arrayContaining(['builtin-distortion', 'builtin-gain'])
            );
        });
    });
});
