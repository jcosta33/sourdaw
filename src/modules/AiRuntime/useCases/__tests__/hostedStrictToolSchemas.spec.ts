import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { createAnswerInterpretationToolSchema } from '../../models/AnswerInterpretation';
import { CREATIVE_INTERPRETATION_TOOL_NAME } from '../../models/CreativeInterpretation';
import { type PlanningProfile } from '../../models/PlanningProfile';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { generateAnthropicToolCalls } from '../../repositories/cloudLlm/cloudInference/generateAnthropicToolCalls';
import { generateOpenAiResponsesToolCalls } from '../../repositories/cloudLlm/cloudInference/generateOpenAiResponsesToolCalls';
import { encodeWireToolName } from '../../repositories/cloudLlm/cloudInference/encodeWireToolName';
import { AUTO_TOOL_CHOICE } from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import {
    compileProviderAdapterInstallation,
    OPENAI_RESPONSES_ADAPTER_ID,
} from '../../repositories/providerAdapterRegistry';
import { agentReferenceStore } from '../../stores/agentReferenceStore';
import { createPlanningInterpretationToolSchema } from '../createPlanningInterpretationToolSchema';
import { getProjectContext } from '../getProjectContext';
import { getHostedProposalWireToolSchema } from '../llmOrchestration/getHostedProposalWireToolSchema';
import {
    type PlanningAnswerPhase,
    projectPlanningProviderToolSchemas,
    type WholeRequestIntakePhase,
} from '../projectPlanningProviderToolSchemas';
import { projectWorkflowMetricToolSchemas } from '../projectWorkflowMetricToolSchemas';
import { preparePromptPlanning } from '../promptPlanning/preparePromptPlanning';

import { createPlanningProject } from './planningProjectFixture';

registerDeviceEnginePorts();

const transports = vi.hoisted(() => ({ anthropic: vi.fn(), openAi: vi.fn() }));

vi.mock('../../repositories/cloudLlm/cloudInference/requestAnthropicProvider', () => ({
    requestAnthropicProvider: transports.anthropic,
}));

vi.mock('../../repositories/cloudLlm/cloudInference/requestOpenAiProvider', () => ({
    requestHostedOpenAiProvider: transports.openAi,
}));

// A hosted-only chain, so a chat request is offered the brief tools.
vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => ['cloud'],
}));

type Turn = {
    /** A project with no track yet, which leaves some candidate lists with nothing to offer. */
    newProject?: boolean;
    profile?: PlanningProfile;
    phase: PlanningAnswerPhase;
    intake?: WholeRequestIntakePhase;
};

const TURNS: readonly Turn[] = [
    { phase: 'planning' },
    { phase: 'planning', intake: 'pending' },
    { phase: 'planning', intake: 'admitted' },
    { phase: 'planning', intake: 'workflow-admitted' },
    { phase: 'intake' },
    { phase: 'answer' },
    { profile: 'readonly-answer', phase: 'planning' },
    { profile: 'readonly-answer', phase: 'intake' },
    { profile: 'readonly-answer', phase: 'answer' },
    { newProject: true, phase: 'planning' },
    { newProject: true, phase: 'planning', intake: 'pending' },
];

function describeTurn({ newProject, profile, phase, intake }: Turn): string {
    const project = newProject === true ? 'new-project ' : '';
    return `${project}${profile ?? 'default'} ${phase} ${intake ?? 'no intake'}`;
}

const PROVIDERS = ['anthropic', 'openai'] as const;

type Provider = (typeof PROVIDERS)[number];

type WireTool = { name: string; strict?: boolean; schema: unknown };

type CapturedTurn = { sources: readonly ToolSchema[]; sentTools: Record<Provider, readonly WireTool[]> };

function createMaskingRequest() {
    const context = createPlanningProject(getProjectContext(), 3);
    const bass = context.tracks[1];
    if (bass === undefined) {
        throw new Error('Expected a Bass track');
    }
    // A sidechain input on the Bass is what publishes the workflow capability selector.
    bass.devices = [{ id: 'bass-sidechain', type: 'builtin-sidechain-compressor', bypassed: false }];
    return { prompt: 'Reduce kick/bass masking without replacing either basic sound.', context };
}

/** The project the app holds before the musician has added anything, read as the app reads it. */
function createNewProjectRequest() {
    return { prompt: 'Make a warm lo-fi beat.', context: getProjectContext() };
}

function prepare({ newProject, profile }: Turn) {
    const { prompt, context } = newProject === true ? createNewProjectRequest() : createMaskingRequest();
    const planning = preparePromptPlanning({
        prompt,
        context,
        projectRevision: captureProjectRevision(),
        profile,
        chatHandOff: true,
    });
    if (planning.kind !== 'prepared') {
        throw new Error('Expected a prepared planning request');
    }
    planning.prepared.transientRead?.dispose();
    return planning.prepared;
}

/** The composition of `createPhaseToolSchemas` in `promptPlanning/runProviderPlanning.ts`. */
function composeTurnTools(turn: Turn) {
    const { profile, phase, intake } = turn;
    const prepared = prepare(turn);
    const schemas = projectWorkflowMetricToolSchemas({
        schemas: prepared.providerToolSchemas,
        phase: intake,
        catalog: prepared.metricCatalog,
        scopes: prepared.workflowMetricScopes,
    }).filter((schema) => schema.function.name !== CREATIVE_INTERPRETATION_TOOL_NAME);
    if (phase === 'intake' && !prepared.readonly) {
        schemas.push(createAnswerInterpretationToolSchema(prepared.answerCatalog));
    }
    if (prepared.creativeCatalog !== undefined) {
        schemas.push(
            createPlanningInterpretationToolSchema({
                creative: prepared.creativeCatalog,
                answer: prepared.answerCatalog,
                binding: prepared.initialPlanningContext.planningBinding,
                metric: prepared.metricCatalog,
                recipeObjectiveDetail: prepared.recipeObjectiveDetail,
            })
        );
    }
    return projectPlanningProviderToolSchemas(schemas, phase, profile, intake);
}

async function sendToAnthropic(toolSchemas: readonly ToolSchema[]): Promise<WireTool[]> {
    transports.anthropic.mockImplementation(async ({ onBodyChunk }) => {
        onBodyChunk(new TextEncoder().encode(JSON.stringify({ content: [], stop_reason: 'end_turn' })));
        return { status: 200, contentType: 'application/json' };
    });
    await generateAnthropicToolCalls({
        runtime: {
            provider: 'anthropic',
            authentication: 'api-key',
            model: 'claude-test',
            session_id: 'provider-session-00000000000000000000000000000000',
        },
        systemPrompt: 'system',
        userMessage: 'user',
        toolSchemas,
        maxOutputTokens: 8192,
        directive: AUTO_TOOL_CHOICE,
        signal: new AbortController().signal,
    });
    const request: { body: string } = transports.anthropic.mock.lastCall?.[0];
    const body: { tools: { name: string; strict?: boolean; input_schema: unknown }[] } = JSON.parse(request.body);
    return body.tools.map(({ name, strict, input_schema }) => ({ name, strict, schema: input_schema }));
}

async function sendToOpenAi(toolSchemas: readonly ToolSchema[]): Promise<WireTool[]> {
    transports.openAi.mockImplementation(async ({ onBodyChunk }) => {
        onBodyChunk(new TextEncoder().encode(JSON.stringify({ id: 'resp', status: 'completed', output: [] })));
        return { status: 200, contentType: 'application/json' };
    });
    await generateOpenAiResponsesToolCalls({
        runtime: {
            provider: 'openai',
            authentication: 'api-key',
            model: 'gpt-4-turbo',
            base_url: 'https://api.openai.com/v1',
            adapter: compileProviderAdapterInstallation({
                adapterId: OPENAI_RESPONSES_ADAPTER_ID,
                providerId: 'openai',
                modelId: 'gpt-4-turbo',
                protocolFamily: 'openai-responses',
                origin: 'https://api.openai.com',
            }),
            session_id: 'provider-session-00000000000000000000000000000000',
        },
        systemPrompt: 'system',
        userMessage: 'user',
        toolSchemas,
        maxOutputTokens: 8192,
        directive: AUTO_TOOL_CHOICE,
        signal: new AbortController().signal,
    });
    const request: { body: string } = transports.openAi.mock.lastCall?.[0];
    const body: { tools: { name: string; strict?: boolean; parameters: unknown }[] } = JSON.parse(request.body);
    return body.tools.map(({ name, strict, parameters }) => ({ name, strict, schema: parameters }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reports what `inspect` finds on every schema object at any depth, with the path leading to it. */
function inspectSchema(node: unknown, path: string, inspect: (node: Record<string, unknown>) => string[]): string[] {
    if (!isRecord(node)) {
        return [];
    }
    const found = inspect(node).map((finding) => `${path}: ${finding}`);
    if (isRecord(node.properties)) {
        for (const [key, child] of Object.entries(node.properties)) {
            found.push(...inspectSchema(child, `${path}.${key}`, inspect));
        }
    }
    found.push(...inspectSchema(node.items, `${path}[]`, inspect));
    for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
        const branches = node[keyword];
        if (Array.isArray(branches)) {
            for (const [index, branch] of branches.entries()) {
                found.push(...inspectSchema(branch, `${path}.${keyword}[${String(index)}]`, inspect));
            }
        }
    }
    return found;
}

/** An `anyOf` that shares its schema object with a constraining keyword. */
function crowdedAnyOf(node: Record<string, unknown>): string[] {
    const siblings = Object.keys(node).filter((key) => !['anyOf', 'title', 'description'].includes(key));
    return 'anyOf' in node && siblings.length > 0 ? [`anyOf beside ${siblings.join(', ')}`] : [];
}

/** A choice list that offers nothing. */
function emptyEnum(node: Record<string, unknown>): string[] {
    return Array.isArray(node.enum) && node.enum.length === 0 ? ['empty enum'] : [];
}

describe('tool schemas on the hosted requests', () => {
    const capturedByTurn = new Map<string, CapturedTurn>();

    function readTurn(label: string): CapturedTurn {
        const captured = capturedByTurn.get(label);
        if (captured === undefined) {
            throw new Error(`No request was captured for the ${label} turn`);
        }
        return captured;
    }

    function readStrictAnthropicTools(label: string): readonly WireTool[] {
        return readTurn(label).sentTools.anthropic.filter((tool) => tool.strict === true);
    }

    // Building the planning tools the first time is slow on a loaded machine, hence the longer hook timeout.
    beforeAll(async () => {
        // A loaded reference is what offers analysis.compareReference.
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
        for (const turn of TURNS) {
            const sources = composeTurnTools(turn).map(getHostedProposalWireToolSchema);
            capturedByTurn.set(describeTurn(turn), {
                sources,
                sentTools: { anthropic: await sendToAnthropic(sources), openai: await sendToOpenAi(sources) },
            });
        }
    }, 30_000);

    afterAll(() => {
        agentReferenceStore.set({ reference: null, loadEpoch: 0 });
    });

    it.each(TURNS.map((turn) => ({ label: describeTurn(turn) })))(
        'never put anyOf beside another constraining keyword on the Anthropic $label turn',
        ({ label }) => {
            const strictTools = readStrictAnthropicTools(label);
            const found = strictTools.flatMap((tool) =>
                inspectSchema(tool.schema, `anthropic > ${label} > ${tool.name}`, crowdedAnyOf)
            );

            expect(strictTools.length).toBeGreaterThan(0);
            expect(found).toEqual([]);
        }
    );

    // Every tool, strict or not: Anthropic is sent the projected schema either way.
    it.each(PROVIDERS.flatMap((provider) => TURNS.map((turn) => ({ provider, label: describeTurn(turn) }))))(
        'send no empty enum on the $provider $label turn',
        ({ provider, label }) => {
            const sentTools = readTurn(label).sentTools[provider];
            const found = sentTools.flatMap((tool) =>
                inspectSchema(tool.schema, `${provider} > ${label} > ${tool.name}`, emptyEnum)
            );

            expect(sentTools.length).toBeGreaterThan(0);
            expect(found).toEqual([]);
        }
    );

    // Without this the empty-enum cases could pass because no captured tool ever had one.
    it.each(PROVIDERS)('include tools for %s whose source offered an empty choice list', (provider) => {
        const found = TURNS.flatMap((turn) => {
            const label = describeTurn(turn);
            const { sources, sentTools } = readTurn(label);
            const sentNames = new Set(sentTools[provider].map((tool) => tool.name));
            return sources
                .filter((source) => sentNames.has(encodeWireToolName(source.function.name)))
                .flatMap((source) =>
                    inspectSchema(source.function.parameters, `${label} > ${source.function.name}`, emptyEnum)
                );
        });

        expect(found).not.toEqual([]);
    });

    it('include the workflow selector once intake is admitted', () => {
        const strictTools = readStrictAnthropicTools(describeTurn({ phase: 'planning', intake: 'admitted' }));

        expect(strictTools.map((tool) => tool.name)).toContain(WORKFLOW_CAPABILITY_TOOL_NAME);
    });
});
