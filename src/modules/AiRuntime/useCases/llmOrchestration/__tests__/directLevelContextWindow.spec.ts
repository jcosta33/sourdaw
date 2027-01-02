import { describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { BRIEF_COMPILE_TOOL_NAME } from '../../../models/AgentToolCatalogNames';
import {
    LOCAL_PLANNING_PROMPT_HEADROOM_FLOOR_TOKENS,
    LOCAL_PLANNING_REPLY_RESERVE_TOKENS,
    LOCAL_PLANNING_TEMPLATE_OVERHEAD_TOKENS,
} from '../../../models/LocalPlanningBudget';
import { THREAD_CONTEXT_MAX_BYTES } from '../../../models/ThreadContext';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { getWebLlmContextWindowSize } from '../../../repositories/webLlm/getWebLlmContextWindowSize';
import { buildPlanningSystemPrompt } from '../../../transformers/buildPlanningSystemPrompt';
import { estimateConservativePromptTokens } from '../../../transformers/estimateConservativePromptTokens';
import { createPlanningProject, fixtureUuid } from '../../__tests__/planningProjectFixture';
import { createFullThreadContext } from '../../__tests__/threadContextFixture';
import { buildAgentContext } from '../../buildAgentContext';
import { getPlanningProviderToolSchemas } from '../../getPlanningProviderToolSchemas';
import { getProjectContext } from '../../getProjectContext';
import { projectPlanningProviderToolSchemas } from '../../projectPlanningProviderToolSchemas';
import { generateToolPlanningOutcome, WEBLLM_TOOL_BUDGET } from '../inference';

registerDeviceEnginePorts();

const mocks = vi.hoisted(() => ({ completion: vi.fn(), toolCalls: vi.fn() }));
vi.mock('../../../models/ModelInfo', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../models/ModelInfo')>();
    return {
        ...actual,
        DEFAULT_WEBLLM_MODEL_ID: 'Qwen3-8B-q4f16_1-MLC',
        WEBLLM_PLANNING_MODEL_IDS: new Set(['Qwen3-8B-q4f16_1-MLC', 'Llama-3.1-70B-Instruct-q3f16_1-MLC']),
    };
});
vi.mock('../backendResolution/getBackendChain', () => ({ getBackendChain: () => ['webllm'] }));
vi.mock('../../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));
vi.mock('../../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: mocks.completion,
}));
vi.mock('../../../repositories/webLlm/toolCalling', () => ({ generateWebLlmToolCalls: mocks.toolCalls }));

type LocalPlanningTurn = { systemText: string; userText: string; tools: ToolSchema[]; groupId: string };

async function sendLocalPlanningTurn(prompt: string): Promise<LocalPlanningTurn> {
    mocks.completion.mockClear();
    mocks.toolCalls.mockClear();
    const base = createPlanningProject(getProjectContext(), 5);
    const groupId = `vca-${fixtureUuid('direct-level-window')}`;
    const context = {
        ...base,
        metronomeVolume: 0.5,
        tracks: [
            ...base.tracks,
            {
                ...base.tracks[0]!,
                id: groupId,
                name: 'Drums VCA',
                kind: 'vca',
                gain: 0.75,
                muted: false,
                clips: [],
                clipCount: 0,
                devices: [],
                deviceCount: 0,
                sends: [],
            },
        ],
    };
    const tools = projectPlanningProviderToolSchemas(getPlanningProviderToolSchemas(undefined, { offersBrief: true }));
    const system = buildPlanningSystemPrompt();
    const receipt = {
        callId: 'call-1',
        toolName: 'project.query',
        status: 'success',
        data: { trackId: 'track-3', name: 'Lead Vocal', gainDb: -6.2, devices: ['builtin-eq'] },
    };
    const summary =
        `Application-owned tool receipts from turn 1 follow as JSON.\n${JSON.stringify({ receipts: Array.from({ length: 64 }, () => receipt) })}`.slice(
            0,
            8192
        );
    const built = buildAgentContext({
        fixedPolicy: system,
        prompt,
        context,
        projectRevision: 'revision-1',
        receipts: [{ id: 'application-tool-loop', summary }],
        capabilitySchemas: tools.map((tool) => ({ name: tool.function.name, schemaVersion: 1 })),
        thread: createFullThreadContext(),
    });
    const actual = await vi.importActual<typeof import('../../../repositories/webLlm/toolCalling')>(
        '../../../repositories/webLlm/toolCalling'
    );
    mocks.toolCalls.mockImplementation(actual.generateWebLlmToolCalls);
    mocks.completion.mockResolvedValue('[]');
    const outcome = await generateToolPlanningOutcome(
        system,
        built.message,
        tools,
        undefined,
        prompt,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        built.localMessage,
        { keptCapabilityIds: built.localWorkflowCapabilityIds }
    );
    expect(outcome).toMatchObject({ status: 'complete' });
    const [systemText, userText] = mocks.completion.mock.calls[0] ?? [];
    if (typeof systemText !== 'string' || typeof userText !== 'string') {
        throw new TypeError('Expected the local request to reach the engine.');
    }
    expect(userText).toBe(built.localMessage);
    return { systemText, userText, tools: mocks.toolCalls.mock.calls[0]?.[2] ?? [], groupId };
}

function chargeLocalPlanningTurn({ systemText, userText }: LocalPlanningTurn): number {
    const section = `\n\nthread_context:\n${userText.split('\n\nthread_context:\n')[1]?.split('\n\n')[0] ?? ''}`;
    return (
        estimateConservativePromptTokens(systemText) +
        estimateConservativePromptTokens(userText.replace(section, '')) +
        LOCAL_PLANNING_TEMPLATE_OVERHEAD_TOKENS +
        THREAD_CONTEXT_MAX_BYTES.local +
        LOCAL_PLANNING_REPLY_RESERVE_TOKENS
    );
}

describe('direct level context window', () => {
    it('offers the VCA and metronome context, the brief compiler and no workflow action tool', async () => {
        const turn = await sendLocalPlanningTurn('make the chorus wider and tame the harshness on the lead vocal');
        expect(turn.tools).toHaveLength(14);
        expect(turn.tools.map((tool) => tool.function.name)).toContain(BRIEF_COMPILE_TOOL_NAME);
        expect(turn.tools.length).toBeLessThanOrEqual(WEBLLM_TOOL_BUDGET);
        expect(turn.userText).toContain(turn.groupId);
        expect(turn.userText).toContain('metronomeVolumeDb');
    });

    it.each([
        'make the chorus wider and tame the harshness on the lead vocal',
        'tame the harshness on the lead vocal',
        'make the vocal warmer',
        'make the lead vocal brighter than the snare',
        'the snare sounds boxy in the verse',
    ])('leaves the headroom floor for %j with the tools production sends', async (prompt) => {
        const cost = chargeLocalPlanningTurn(await sendLocalPlanningTurn(prompt));
        const windowTokens = getWebLlmContextWindowSize();
        expect(
            windowTokens - cost,
            `local planning prompt leaves ${String(windowTokens - cost)} tokens of headroom: cost ${String(cost)} in a ${String(windowTokens)}-token window, floor ${String(LOCAL_PLANNING_PROMPT_HEADROOM_FLOOR_TOKENS)}`
        ).toBeGreaterThanOrEqual(LOCAL_PLANNING_PROMPT_HEADROOM_FLOOR_TOKENS);
    });
});
