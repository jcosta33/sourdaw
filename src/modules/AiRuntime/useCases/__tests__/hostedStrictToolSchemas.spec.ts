import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { fillCommandPaletteLabelsPort } from '#/app/__tests__/fillCommandPaletteLabelsPort';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { type PlanningProfile } from '../../models/PlanningProfile';
import { type ProjectContext } from '../../models/ProjectContext';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { generateAnthropicToolCalls } from '../../repositories/cloudLlm/cloudInference/generateAnthropicToolCalls';
import { generateOpenAiResponsesToolCalls } from '../../repositories/cloudLlm/cloudInference/generateOpenAiResponsesToolCalls';
import { AUTO_TOOL_CHOICE } from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import {
    compileProviderAdapterInstallation,
    OPENAI_RESPONSES_ADAPTER_ID,
} from '../../repositories/providerAdapterRegistry';
import { agentReferenceStore } from '../../stores/agentReferenceStore';
import { getProjectContext } from '../getProjectContext';
import { getHostedProposalWireToolSchema } from '../llmOrchestration/getHostedProposalWireToolSchema';
import { projectPlanningProviderToolSchemas } from '../projectPlanningProviderToolSchemas';
import { preparePromptPlanning } from '../promptPlanning/preparePromptPlanning';

import { createPlanningProject } from './planningProjectFixture';

registerDeviceEnginePorts();
fillCommandPaletteLabelsPort();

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
    request: RequestName;
    profile?: PlanningProfile;
};

type RequestName = 'masking' | 'new-project' | 'four-drum-gain' | 'absent-track';

const TURNS: readonly Turn[] = [
    { request: 'masking' },
    { request: 'masking', profile: 'readonly-answer' },
    { request: 'new-project' },
    { request: 'four-drum-gain' },
    { request: 'absent-track' },
];

function describeTurn({ request, profile }: Turn): string {
    return `${request} ${profile ?? 'default'}`;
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
    bass.devices = [{ id: 'bass-sidechain', type: 'builtin-sidechain-compressor', bypassed: false }];
    return { prompt: 'Reduce kick/bass masking without replacing either basic sound.', context };
}

function createNewProjectRequest() {
    return { prompt: 'Make a warm lo-fi beat.', context: getProjectContext() };
}

function createUnselectedProject(trackCount: number): ProjectContext {
    const project = createPlanningProject(getProjectContext(), trackCount);
    return { ...project, selectedTrackId: null, selectedClipId: null, selectedClipIds: [] };
}

const DRUM_TRACK_NAMES = ['Kick', 'Snare', 'Hi-Hat', 'Overheads'];

function createFourDrumGainRequest() {
    const project = createUnselectedProject(8);
    const tracks = project.tracks.map((track, index) => {
        const name = DRUM_TRACK_NAMES[index];
        if (name === undefined) {
            return track;
        }
        const clips = track.clips.map((clip) => ({ ...clip, name: clip.name.replace(track.name, name) }));
        return { ...track, name, clips };
    });
    return { prompt: 'Set the gain of all four drum tracks to -3 dB.', context: { ...project, tracks } };
}

function createAbsentTrackRequest() {
    return { prompt: "warm up the 'Banjo' in the chorus", context: createUnselectedProject(5) };
}

const REQUESTS: Record<RequestName, () => { prompt: string; context: ProjectContext }> = {
    masking: createMaskingRequest,
    'new-project': createNewProjectRequest,
    'four-drum-gain': createFourDrumGainRequest,
    'absent-track': createAbsentTrackRequest,
};

function composeTurnTools(turn: Turn): ToolSchema[] {
    const { prompt, context } = REQUESTS[turn.request]();
    const planning = preparePromptPlanning({
        prompt,
        context,
        projectRevision: captureProjectRevision(),
        profile: turn.profile,
        chatHandOff: true,
    });
    if (planning.kind !== 'prepared') {
        throw new Error('Expected a prepared planning request');
    }
    planning.prepared.transientRead?.dispose();
    return projectPlanningProviderToolSchemas(planning.prepared.providerToolSchemas, turn.profile);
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

function crowdedAnyOf(node: Record<string, unknown>): string[] {
    const siblings = Object.keys(node).filter((key) => !['anyOf', 'title', 'description'].includes(key));
    return 'anyOf' in node && siblings.length > 0 ? [`anyOf beside ${siblings.join(', ')}`] : [];
}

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

    beforeAll(async () => {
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

    it('includes the workflow selector directly on general planning turns and omits it on readonly-answer', () => {
        const general = readStrictAnthropicTools(describeTurn({ request: 'masking' }));
        const readonly = readStrictAnthropicTools(describeTurn({ request: 'masking', profile: 'readonly-answer' }));

        expect(general.map((tool) => tool.name)).toContain(WORKFLOW_CAPABILITY_TOOL_NAME);
        expect(readonly.map((tool) => tool.name)).not.toContain(WORKFLOW_CAPABILITY_TOOL_NAME);
    });
});
