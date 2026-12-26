import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getAgentMeasurementMetricIds } from '#/modules/AudioAnalysis/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';

import { DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT } from '../../models/DeviceManifestPageLimits';
import { type ProjectContext } from '../../models/ProjectContext';
import { SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA } from '../../models/SemanticCommandList';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import {
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    getAgentToolCatalogSchemas,
    RECIPE_DISCOVERY_TOOL_NAME,
    RECIPE_EXPANSION_TOOL_NAME,
} from '../agentToolCatalog';
import { runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { getApplicationOwnedToolSchemas } from '../getApplicationOwnedToolSchemas';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();

const { mockBridgeGroundedLlmToolCalls } = vi.hoisted(() => ({
    mockBridgeGroundedLlmToolCalls: vi.fn(),
}));

vi.mock('../../transformers/promptParser/parsing', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../transformers/promptParser/parsing')>();
    return {
        ...original,
        tryPresetMatch: vi.fn(original.tryPresetMatch),
        buildPresetContext: vi.fn(original.buildPresetContext),
    };
});

vi.mock('../llmOrchestration/inference', async (importOriginal) => {
    const original = await importOriginal<typeof import('../llmOrchestration/inference')>();
    return {
        ...original,
        generateToolPlanningOutcome: vi.fn(original.generateToolPlanningOutcome),
    };
});

vi.mock('../bridgeLlmCommandBatch', async (importOriginal) => {
    const original = await importOriginal<typeof import('../bridgeLlmCommandBatch')>();
    return {
        ...original,
        bridgeLlmCommandBatch: mockBridgeGroundedLlmToolCalls,
    };
});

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
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

describe('agent tool catalog', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockBridgeGroundedLlmToolCalls.mockReset();
    });

    afterEach(() => {
        pluginScanStore.set(defaultPluginScanState);
        vi.restoreAllMocks();
    });

    it('publishes discriminated catalog discovery arguments that match the application contract', () => {
        const catalogSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === AGENT_CATALOG_DISCOVERY_TOOL_NAME
        );
        const indexSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME
        );

        expect(catalogSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                category: {
                    type: 'string',
                    enum: [
                        'query',
                        'resolve',
                        'capability',
                        'catalog',
                        'preview',
                        'command',
                        'commit',
                        'history',
                        'render',
                        'analysis',
                        'approval',
                    ],
                },
                names: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 8,
                    items: { type: 'string', minLength: 1, maxLength: 128 },
                },
                page: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', minimum: 1, maximum: 8 },
                        cursor: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^[A-Za-z0-9_-]+$' },
                    },
                    additionalProperties: false,
                },
            },
            required: ['category', 'names'],
            additionalProperties: false,
        });
        expect(indexSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                intent: { type: 'string', minLength: 1, maxLength: 512 },
                page: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', minimum: 1, maximum: 8 },
                        cursor: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^[A-Za-z0-9_-]+$' },
                    },
                    additionalProperties: false,
                },
            },
            required: ['intent'],
            additionalProperties: false,
        });
        expect(indexSchema?.function.parameters.properties).not.toHaveProperty('category');
        expect(indexSchema?.function.parameters.properties).not.toHaveProperty('names');
    });

    it('publishes every filter the project owner admits on project.query, with its types and bounds', () => {
        const projectQuery = getAgentToolCatalogSchemas().find((schema) => schema.function.name === 'project.query');
        const filters = projectQuery?.function.parameters.properties.filters;
        const stringBound = { type: 'string', minLength: 1, maxLength: 256 };

        expect(filters).toEqual({
            type: 'object',
            additionalProperties: false,
            properties: {
                stableId: stringBound,
                exactName: stringBound,
                fuzzyName: stringBound,
                kind: stringBound,
                tag: stringBound,
                role: stringBound,
                parentId: stringBound,
                sectionId: stringBound,
                deviceType: stringBound,
                deviceCategory: stringBound,
                routeFromId: stringBound,
                routeToId: stringBound,
                assetType: stringBound,
                selected: { type: 'boolean' },
                locked: { type: 'boolean' },
                muted: { type: 'boolean' },
                soloed: { type: 'boolean' },
                hasAutomation: { type: 'boolean' },
                startBeat: { type: 'number' },
                endBeat: { type: 'number' },
                minInferredConfidence: { type: 'number', minimum: 0, maximum: 1 },
                contentType: { type: 'string', enum: ['audio', 'midi'] },
            },
        });
    });

    it('admits a published filter and still refuses an unknown key or a wrong-typed value', () => {
        const parameters = getAgentToolCatalogSchemas().find((schema) => schema.function.name === 'project.query')
            ?.function.parameters;
        const call = (filters: Record<string, unknown>) => ({ type: 'object', filters });

        expect(matchesJsonSchema(call({ exactName: 'Lead Vocal' }), parameters)).toBe(true);
        expect(matchesJsonSchema(call({ unknownFilter: 'x' }), parameters)).toBe(false);
        expect(matchesJsonSchema(call({ startBeat: '4' }), parameters)).toBe(false);
        expect(matchesJsonSchema(call({ minInferredConfidence: 1.5 }), parameters)).toBe(false);
        expect(matchesJsonSchema(call({ contentType: 'video' }), parameters)).toBe(false);
    });

    it('publishes a bounded decline contract that cannot smuggle a batch past the proposal tool', () => {
        const declineSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === COMMAND_BATCH_DECLINE_TOOL_NAME
        );

        expect(declineSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['clarify', 'unsupported'] },
                reason: { type: 'string', minLength: 1, maxLength: 512 },
                questions: {
                    type: 'array',
                    maxItems: 4,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
            },
            required: ['kind', 'reason', 'questions'],
            additionalProperties: false,
        });
        expect(declineSchema?.function.parameters.properties).not.toHaveProperty('commands');
        expect(declineSchema?.function.parameters.properties).not.toHaveProperty('list');
    });

    it('publishes only read-only entry and closed factual completion, without provider prose or batch', () => {
        const answerSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === ANSWER_RESPOND_TOOL_NAME
        );
        const identifier = { type: 'string', minLength: 1, maxLength: 256 };
        const reference = {
            type: 'object',
            additionalProperties: false,
            properties: {
                callId: identifier,
                targetId: identifier,
                metricId: { enum: getAgentMeasurementMetricIds() },
                band: identifier,
            },
            required: ['callId', 'targetId', 'metricId'],
        };
        const statement = (kind: string, properties: Record<string, unknown>) => ({
            type: 'object',
            additionalProperties: false,
            properties: { kind: { const: kind }, ...properties },
            required: ['kind', ...Object.keys(properties)],
        });
        expect(answerSchema?.function.parameters).toEqual({
            type: 'object',
            additionalProperties: false,
            properties: {
                intakeCallId: identifier,
                statements: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 16,
                    items: {
                        oneOf: [
                            statement('metric', { reference }),
                            statement('difference', { left: reference, right: reference }),
                            statement('ranking', {
                                references: { type: 'array', minItems: 1, maxItems: 32, items: reference },
                                operation: { enum: ['ascending', 'descending', 'minimum', 'maximum'] },
                            }),
                            statement('project-fact', {
                                fact: { enum: ['summary', 'tempo', 'tracks', 'sections', 'transport', 'settings'] },
                            }),
                            statement('query-page', { callId: identifier }),
                            statement('source-onsets', { callId: identifier }),
                            statement('recipe', { callId: identifier, recipeId: identifier }),
                            statement('limitation', {
                                code: {
                                    enum: [
                                        'measurement-unavailable',
                                        'timing-unavailable',
                                        'bounded-evidence',
                                        'perception-not-inferred',
                                    ],
                                },
                            }),
                        ],
                    },
                },
            },
            required: [],
            anyOf: [
                { type: 'object', properties: {}, required: [], additionalProperties: false },
                { required: ['intakeCallId', 'statements'] },
            ],
        });
        expect(answerSchema?.function.description).toContain('analysis.measure');
        expect(answerSchema?.function.description).toContain('Alone');
        expect(answerSchema?.function.description).toContain('callId');
        if (answerSchema === undefined) {
            throw new Error('Expected the answer schema');
        }
        const parameters = answerSchema.function.parameters;
        const completion = {
            intakeCallId: 'intake',
            statements: [{ kind: 'metric', reference: { callId: 'read', targetId: 'master', metricId: 'rms' } }],
        };
        expect(matchesJsonSchema({}, parameters)).toBe(true);
        expect(matchesJsonSchema(completion, parameters)).toBe(true);
        expect(matchesJsonSchema({ text: 'Invented', evidenceCallIds: [] }, parameters)).toBe(false);
        expect(matchesJsonSchema({ ...completion, commands: [] }, parameters)).toBe(false);
        expect(matchesJsonSchema({ ...completion, statements: [] }, parameters)).toBe(false);
        expect(
            matchesJsonSchema({ ...completion, statements: Array(17).fill(completion.statements[0]) }, parameters)
        ).toBe(false);
        expect(
            matchesJsonSchema(
                {
                    intakeCallId: 'intake',
                    statements: [
                        { kind: 'metric', reference: { callId: 'read', targetId: 'master', metricId: 'not-a-metric' } },
                    ],
                },
                parameters
            )
        ).toBe(false);
    });

    it('publishes a recipe-discovery contract whose role enum matches the mixing recipe catalog', () => {
        const roles = getMixRecipeCatalog().roles;
        const recipeSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === RECIPE_DISCOVERY_TOOL_NAME
        );

        expect(recipeSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                descriptors: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 4,
                    items: { type: 'string', minLength: 1, maxLength: 48 },
                },
                presetTerms: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 4,
                    items: { type: 'string', minLength: 1, maxLength: 48 },
                    description: 'Factory preset name or tag words.',
                },
                targetId: { type: 'string', minLength: 1, maxLength: 256 },
                role: { type: 'string', enum: [...roles] },
                limit: { type: 'integer', minimum: 1, maximum: 8 },
            },
            required: [],
            additionalProperties: false,
        });
    });

    it('publishes a recipe-expansion contract with a closed key set and bounded values', () => {
        const roles = getMixRecipeCatalog().roles;
        const expansionSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === RECIPE_EXPANSION_TOOL_NAME
        );

        expect(expansionSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                recipeId: { type: 'string', minLength: 1, maxLength: 64 },
                targetId: { type: 'string', minLength: 1, maxLength: 256 },
                role: { type: 'string', enum: [...roles] },
                values: {
                    type: 'array',
                    maxItems: 16,
                    items: {
                        type: 'object',
                        properties: {
                            step: { type: 'integer', minimum: 0, maximum: 15, description: expect.any(String) },
                            paramId: { type: 'string', minLength: 1, maxLength: 64 },
                            value: { type: 'number', description: expect.any(String) },
                        },
                        required: ['step', 'paramId', 'value'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['recipeId', 'targetId'],
            additionalProperties: false,
        });
    });

    it('publishes the device-manifest read contract with the shared parameter page limit and cursor grammar', () => {
        const manifestSchema = getAgentToolCatalogSchemas().find(
            (schema) => schema.function.name === AGENT_DEVICE_MANIFEST_TOOL_NAME
        );

        expect(manifestSchema?.function.parameters).toEqual({
            type: 'object',
            properties: {
                types: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 8,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
                parameterIds: {
                    type: 'array',
                    minItems: 1,
                    maxItems: DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT,
                    uniqueItems: true,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
                page: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', minimum: 1, maximum: DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT },
                        cursor: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^[A-Za-z0-9_-]+$' },
                        index: { type: 'boolean', enum: [true] },
                    },
                    additionalProperties: false,
                },
            },
            // `types` is optional since #4371: a call with no arguments lists the device catalogue.
            required: [],
            additionalProperties: false,
        });
    });

    it('publishes the complete semantic-list grammar from the public versioned contract', () => {
        const proposalSchema = getApplicationOwnedToolSchemas().find(
            (schema: ToolSchema) => schema.function.name === 'command.batch.propose'
        );

        expect(proposalSchema?.function.parameters.properties.list).toEqual(SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA);
        expect(SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA).toMatchObject({
            type: 'object',
            additionalProperties: false,
            properties: {
                schemaVersion: { type: 'integer', enum: [1] },
                items: {
                    items: {
                        additionalProperties: false,
                        properties: {
                            selector: {
                                additionalProperties: false,
                                properties: {
                                    entity: {
                                        enum: ['track', 'clip', 'device', 'automation-lane', 'adjustment-layer'],
                                    },
                                    where: { additionalProperties: false },
                                    condition: { additionalProperties: false },
                                    quantity: { additionalProperties: false },
                                },
                            },
                            repeat: { additionalProperties: false },
                            dependsOn: { type: 'array', uniqueItems: true },
                        },
                    },
                },
            },
        });
    });

    it('keeps provider planning on a compact catalog, discovers command schemas dynamically, and returns only a proposal', async () => {
        expect(getApplicationOwnedToolSchemas().map((schema: ToolSchema) => schema.function.name)).toEqual([
            'project.query',
            'project.discover',
            'project.resolve',
            'agent.capabilities',
            'agent.catalog.discover',
            'agent.command-index.search',
            'transform.compile',
            'device.factory-manifest.read',
            'command.batch.propose',
            'command.batch.decline',
            'answer.respond',
            'command.history',
            'render.request',
            'analysis.request',
            'analysis.measure',
            'analysis.detectTransients',
            'analysis.compareReference',
            'recipe.discover',
            'recipe.expand',
            'brief.compile',
        ]);

        vi.mocked(generateToolPlanningOutcome)
            .mockImplementationOnce(async (_system, userMessage, schemas) => ({
                status: 'complete',
                toolCalls: literalMetricIntakeTurn(userMessage, schemas),
                proposal: null,
            }))
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'catalog-1',
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', names: ['setTempo'] },
                    },
                ],
                proposal: null,
            })
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'proposal-1',
                        name: 'command.batch.propose',
                        arguments: {
                            commands: [{ name: 'setTempo', arguments: { bpm: 128 } }],
                        },
                    },
                ],
                proposal: null,
            });
        mockBridgeGroundedLlmToolCalls.mockImplementation(({ calls }: { calls: unknown }) => ({
            actions: [{ type: 'setTempo', payload: { bpm: 128 } }],
            rejections: [],
            ...(expect(calls).toEqual([{ name: 'setTempo', arguments: { bpm: 128 } }]), {}),
        }));

        const result = await parsePromptToActions({
            prompt: 'set the tempo to 128',
            context,
            projectRevision: 'revision-2',
        });

        const firstTurnSchemas = vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[2] ?? [];
        expect(firstTurnSchemas.some((schema: ToolSchema) => schema.function.name === 'setTempo')).toBe(false);
        expect(firstTurnSchemas.some((schema: ToolSchema) => schema.function.name === 'agent.catalog.discover')).toBe(
            true
        );
        // The reference comparison is published to the planner only while the user has loaded one.
        expect(
            firstTurnSchemas.some((schema: ToolSchema) => schema.function.name === 'analysis.compareReference')
        ).toBe(false);
        expect(vi.mocked(generateToolPlanningOutcome).mock.calls[2]?.[1]).toContain('catalog-1');
        expect(result.actions).toEqual([{ type: 'setTempo', payload: { bpm: 128 } }]);
    });

    it('grounds the next shared provider-loop turn with the application-owned device manifest without mutation authority', async () => {
        const requestTurn = vi
            .fn()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'device-manifest-1',
                        name: 'device.factory-manifest.read',
                        arguments: { types: ['builtin-sidechain-compressor'] },
                    },
                ],
            })
            .mockResolvedValueOnce({ status: 'complete', toolCalls: [] });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'device-manifest-loop',
            terminalToolNames: new Set(['command.batch.propose']),
            requestTurn,
        });

        expect(requestTurn.mock.calls[1]?.[0].receiptContext).toContain('device-manifest-1');
        expect(requestTurn.mock.calls[1]?.[0].receiptContext).toContain('sourdaw.agent-device-factory-manifest');
        expect(result).toMatchObject({
            receipts: [
                {
                    data: {
                        devices: [
                            {
                                type: 'builtin-sidechain-compressor',
                                capabilities: {
                                    domain: {
                                        instrumentGeneration: { availability: 'unavailable' },
                                        audioProcessing: { availability: 'available' },
                                    },
                                    runtime: {
                                        liveNode: { availability: 'available' },
                                        noteAcceptance: { availability: 'unavailable' },
                                        sidechainRouting: { availability: 'available' },
                                        offlineRender: { availability: 'conditional' },
                                    },
                                },
                                versions: {
                                    descriptor: expect.stringMatching(/^descriptor-v1:[0-9a-f]{8}$/),
                                    preset: expect.stringMatching(/^preset-v1:[0-9a-f]{8}$/),
                                    runtime: expect.stringMatching(/^runtime-v1:[0-9a-f]{8}$/),
                                    composite: expect.stringMatching(/^builtin-factory-v2:/),
                                },
                                runtime: {
                                    live: {
                                        ports: {
                                            inputs: 2,
                                            outputs: 1,
                                            externalInputs: 1,
                                            sidechainRouting: 'available',
                                        },
                                        latency: { kind: 'fixed-samples', samples: 128 },
                                    },
                                    offline: { availability: 'conditional' },
                                },
                            },
                        ],
                    },
                },
            ],
        });
        expect(mockBridgeGroundedLlmToolCalls).not.toHaveBeenCalled();
    });

    it('does not let a provider-selected factory read enlarge beyond its exact external type set', async () => {
        const first = {
            id: 'first',
            descriptor_id: 'org.example.first',
            name: 'First',
            vendor: 'Example',
            format: 'clap',
            category: 'effect',
            path: '/private/plugins/first.clap',
            version: '1.0.0',
            num_inputs: 2,
            num_outputs: 2,
            num_parameters: 1,
            has_custom_ui: false,
        };
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                first,
                { ...first, id: 'second', descriptor_id: 'org.example.second', path: '/private/plugins/second.clap' },
            ],
        });
        const requestTurn = vi
            .fn()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'external-device-manifest',
                        name: 'device.factory-manifest.read',
                        arguments: { types: ['clap:org.example.first'] },
                    },
                ],
            })
            .mockResolvedValueOnce({ status: 'complete', toolCalls: [] });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'external-device-manifest-loop',
            terminalToolNames: new Set(['command.batch.propose']),
            requestTurn,
        });

        const manifest = result.receipts[0]?.data as { devices: Array<{ type: string }> };
        expect(manifest.devices.map((device) => device.type)).toEqual(['clap:org.example.first']);
        expect(JSON.stringify(manifest)).not.toContain('/private/plugins/first.clap');
        expect(JSON.stringify(manifest)).not.toContain('/private/plugins/second.clap');
        expect(mockBridgeGroundedLlmToolCalls).not.toHaveBeenCalled();
    });

    it('rejects a direct primitive provider call before grounding when it did not enter through a catalog proposal', async () => {
        vi.mocked(generateToolPlanningOutcome)
            .mockImplementationOnce(async (_system, userMessage, schemas) => ({
                status: 'complete',
                toolCalls: literalMetricIntakeTurn(userMessage, schemas),
                proposal: null,
            }))
            .mockResolvedValue({
                status: 'complete',
                toolCalls: [{ id: 'direct-set-tempo', name: 'setTempo', arguments: { bpm: 128 } }],
                proposal: null,
            });
        mockBridgeGroundedLlmToolCalls.mockReturnValue({
            actions: [{ type: 'setTempo', payload: { bpm: 128 } }],
            rejections: [],
        });

        const result = await parsePromptToActions({
            prompt: 'set the tempo to 128',
            context,
            projectRevision: 'revision-2',
        });

        expect(result).toMatchObject({
            actions: [],
            rejectionReason: 'Provider planning rejected: Provider requested an unavailable application tool.',
        });
        expect(mockBridgeGroundedLlmToolCalls).not.toHaveBeenCalled();
    });

    it('rejects a forged command batch proposal before grounding when this loop never disclosed its primitive', async () => {
        vi.mocked(generateToolPlanningOutcome)
            .mockImplementationOnce(async (_system, userMessage, schemas) => ({
                status: 'complete',
                toolCalls: literalMetricIntakeTurn(userMessage, schemas),
                proposal: null,
            }))
            .mockResolvedValue({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'forged-proposal',
                        name: 'command.batch.propose',
                        arguments: {
                            commands: [{ name: 'setTempo', arguments: { bpm: 128 } }],
                        },
                    },
                ],
                proposal: null,
            });
        mockBridgeGroundedLlmToolCalls.mockReturnValue({
            actions: [{ type: 'setTempo', payload: { bpm: 128 } }],
            rejections: [],
        });

        const result = await parsePromptToActions({
            prompt: 'set the tempo to 128',
            context,
            projectRevision: 'revision-2',
        });

        expect(result).toMatchObject({
            actions: [],
            rejectionReason:
                'Provider planning rejected: Provider command proposal referenced an undiscovered catalog command.',
        });
        expect(mockBridgeGroundedLlmToolCalls).not.toHaveBeenCalled();
    });

    it('rejects command discovery that attempts registry enumeration and accepts only named bounded pages', async () => {
        const requestTurn = vi
            .fn()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'catalog-enumeration',
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', page: { limit: 1 } },
                    },
                ],
            })
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'catalog-page-1',
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', names: ['setTempo'], page: { limit: 1 } },
                    },
                ],
            })
            .mockResolvedValueOnce({ status: 'complete', toolCalls: [] });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'catalog-page-loop',
            terminalToolNames: new Set(['command.batch.propose']),
            requestTurn,
        });

        expect(result).toMatchObject({
            status: 'complete',
            receipts: [
                {
                    callId: 'catalog-enumeration',
                    status: 'failure',
                    error: { code: 'invalid-tool-arguments' },
                },
                {
                    callId: 'catalog-page-1',
                    toolName: 'agent.catalog.discover',
                    data: {
                        page: { limit: 1, offset: 0 },
                        nextCursor: null,
                        items: [expect.objectContaining({ function: expect.any(Object) })],
                    },
                },
            ],
        });
        expect(requestTurn.mock.calls[2]?.[0].receiptContext).toContain('catalog-page-1');
    });

    it('binds a catalog cursor to its category and ordered requested names', async () => {
        const firstPage = await runApplicationOwnedToolLoop({
            loopId: 'catalog-cursor-first',
            terminalToolNames: new Set(['command.batch.propose']),
            limits: { maxTurns: 3 },
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 'catalog-cursor-first-page',
                            name: 'agent.catalog.discover',
                            arguments: {
                                category: 'command',
                                names: ['setTempo', 'setTimeSignature'],
                                page: { limit: 1 },
                            },
                        },
                    ],
                })
                .mockResolvedValueOnce({ status: 'complete', toolCalls: [] }),
        });
        const firstData = firstPage.receipts[0]?.data as { nextCursor: string | null };

        expect(firstData.nextCursor).toBeTruthy();

        const nextPage = await runApplicationOwnedToolLoop({
            loopId: 'catalog-cursor-next',
            terminalToolNames: new Set(['command.batch.propose']),
            limits: { maxTurns: 3 },
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 'catalog-cursor-next-page',
                            name: 'agent.catalog.discover',
                            arguments: {
                                category: 'command',
                                names: ['setTempo', 'setTimeSignature'],
                                page: { cursor: firstData.nextCursor },
                            },
                        },
                    ],
                })
                .mockResolvedValueOnce({ status: 'complete', toolCalls: [] }),
        });
        expect(nextPage).toMatchObject({
            receipts: [
                {
                    status: 'success',
                    data: {
                        items: [
                            expect.objectContaining({
                                function: expect.objectContaining({ name: 'setTimeSignature' }),
                            }),
                        ],
                    },
                },
            ],
        });

        for (const argumentsValue of [
            { category: 'command', names: ['setTimeSignature', 'setTempo'], page: { cursor: firstData.nextCursor } },
            { category: 'query', names: ['project.query'], page: { cursor: firstData.nextCursor } },
        ]) {
            const replay = await runApplicationOwnedToolLoop({
                loopId: 'catalog-cursor-replay',
                terminalToolNames: new Set(['command.batch.propose']),
                limits: { maxTurns: 3 },
                requestTurn: vi
                    .fn()
                    .mockResolvedValueOnce({
                        status: 'complete',
                        toolCalls: [
                            {
                                id: 'catalog-cursor-replay-page',
                                name: 'agent.catalog.discover',
                                arguments: argumentsValue,
                            },
                        ],
                    })
                    .mockResolvedValueOnce({ status: 'complete', toolCalls: [] }),
            });
            expect(replay).toMatchObject({
                receipts: [{ status: 'failure', error: { code: 'invalid-tool-arguments' } }],
            });
        }
    });

    it('routes advertised render and analysis requests through proposal validation instead of execution', async () => {
        vi.mocked(generateToolPlanningOutcome)
            .mockImplementationOnce(async (_system, userMessage, schemas) => ({
                status: 'complete',
                proposal: null,
                toolCalls: literalMetricIntakeTurn(userMessage, schemas),
            }))
            .mockResolvedValue({
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'render-1',
                        name: 'render.request',
                        arguments: { sectionIds: ['chorus-1'] },
                    },
                    {
                        id: 'analysis-1',
                        name: 'analysis.request',
                        arguments: { scope: 'mix' },
                    },
                ],
            });
        mockBridgeGroundedLlmToolCalls.mockImplementation(({ calls }: { calls: unknown }) => ({
            actions: [
                { type: 'renderProjectSections', payload: { sectionIds: ['chorus-1'] } },
                { type: 'analyzeMix', payload: {} },
            ],
            rejections: [],
            ...(expect(calls).toEqual([
                { name: 'renderProjectSections', arguments: { sectionIds: ['chorus-1'] } },
                { name: 'analyzeMix', arguments: {} },
            ]),
            {}),
        }));

        const result = await parsePromptToActions({
            prompt: 'render and analyze the chorus',
            context,
            projectRevision: 'revision-2',
        });

        expect(mockBridgeGroundedLlmToolCalls).toHaveBeenCalledTimes(1);
        expect(result.rejectionReason ?? '').not.toContain('unavailable application tool');
    });

    it.each([
        { label: 'unknown names', arguments: { category: 'command', names: ['not-a-command'] } },
        { label: 'duplicate names', arguments: { category: 'command', names: ['setTempo', 'setTempo'] } },
        { label: 'over-limit names', arguments: { category: 'command', names: Array(9).fill('setTempo') } },
        {
            label: 'non-canonical cursor',
            arguments: { category: 'command', names: ['setTempo'], page: { cursor: '01' } },
        },
    ])('rejects $label without exposing registry enumeration', async ({ arguments: catalogArguments }) => {
        const requestTurn = vi
            .fn()
            .mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'invalid-catalog-request',
                        name: 'agent.catalog.discover',
                        arguments: catalogArguments,
                    },
                ],
            })
            .mockResolvedValueOnce({ status: 'complete', toolCalls: [] });

        const result = await runApplicationOwnedToolLoop({
            loopId: 'invalid-catalog-loop',
            terminalToolNames: new Set(['command.batch.propose']),
            requestTurn,
        });

        expect(result).toMatchObject({
            status: 'complete',
            receipts: [
                {
                    callId: 'invalid-catalog-request',
                    status: 'failure',
                    error: { code: 'invalid-tool-arguments' },
                },
            ],
        });
    });
});
