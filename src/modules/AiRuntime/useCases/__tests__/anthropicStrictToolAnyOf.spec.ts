import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { createAnswerInterpretationToolSchema } from '../../models/AnswerInterpretation';
import { CREATIVE_INTERPRETATION_TOOL_NAME } from '../../models/CreativeInterpretation';
import { type PlanningProfile } from '../../models/PlanningProfile';
import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { generateAnthropicToolCalls } from '../../repositories/cloudLlm/cloudInference/generateAnthropicToolCalls';
import { AUTO_TOOL_CHOICE } from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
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

const requestProvider = vi.hoisted(() => vi.fn());

vi.mock('../../repositories/cloudLlm/cloudInference/requestAnthropicProvider', () => ({
    requestAnthropicProvider: requestProvider,
}));

// A hosted-only chain, so a chat request is offered the brief tools.
vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => ['cloud'],
}));

type Turn = {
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
];

type WireTool = { name: string; strict?: boolean; input_schema: unknown };

function prepare(profile: PlanningProfile | undefined) {
    const context = createPlanningProject(getProjectContext(), 3);
    const bass = context.tracks[1];
    if (bass === undefined) {
        throw new Error('Expected a Bass track');
    }
    // A sidechain input on the Bass is what publishes the workflow capability selector.
    bass.devices = [{ id: 'bass-sidechain', type: 'builtin-sidechain-compressor', bypassed: false }];
    const planning = preparePromptPlanning({
        prompt: 'Reduce kick/bass masking without replacing either basic sound.',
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
function composeTurnTools({ profile, phase, intake }: Turn) {
    const prepared = prepare(profile);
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

async function sendToAnthropic(turn: Turn): Promise<WireTool[]> {
    requestProvider.mockImplementation(async ({ onBodyChunk }) => {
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
        toolSchemas: composeTurnTools(turn).map(getHostedProposalWireToolSchema),
        maxOutputTokens: 8192,
        directive: AUTO_TOOL_CHOICE,
        signal: new AbortController().signal,
    });
    const request: { body: string } = requestProvider.mock.lastCall?.[0];
    const body: { tools: WireTool[] } = JSON.parse(request.body);
    return body.tools;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every schema object, at any depth, whose `anyOf` shares it with a constraining keyword. */
function findCrowdedAnyOf(node: unknown, path: string): string[] {
    if (!isRecord(node)) {
        return [];
    }
    const found: string[] = [];
    const siblings = Object.keys(node).filter((key) => !['anyOf', 'title', 'description'].includes(key));
    if ('anyOf' in node && siblings.length > 0) {
        found.push(`${path}: anyOf beside ${siblings.join(', ')}`);
    }
    if (isRecord(node.properties)) {
        for (const [key, child] of Object.entries(node.properties)) {
            found.push(...findCrowdedAnyOf(child, `${path}.${key}`));
        }
    }
    found.push(...findCrowdedAnyOf(node.items, `${path}[]`));
    for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
        const branches = node[keyword];
        if (Array.isArray(branches)) {
            for (const [index, branch] of branches.entries()) {
                found.push(...findCrowdedAnyOf(branch, `${path}.${keyword}[${String(index)}]`));
            }
        }
    }
    return found;
}

describe('strict tools on the Anthropic request', () => {
    // A loaded reference is what offers analysis.compareReference.
    beforeAll(() => {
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
    });

    afterAll(() => {
        agentReferenceStore.set({ reference: null, loadEpoch: 0 });
    });

    it('never put anyOf beside another constraining keyword, on any planning turn', async () => {
        const found: string[] = [];
        for (const turn of TURNS) {
            const label = `${turn.profile ?? 'default'} ${turn.phase} ${turn.intake ?? 'no intake'}`;
            const strictTools = (await sendToAnthropic(turn)).filter((tool) => tool.strict === true);

            expect(strictTools.length, label).toBeGreaterThan(0);
            if (label === 'default planning admitted') {
                expect(strictTools.map((tool) => tool.name)).toContain(WORKFLOW_CAPABILITY_TOOL_NAME);
            }
            for (const tool of strictTools) {
                found.push(...findCrowdedAnyOf(tool.input_schema, `${label} > ${tool.name}`));
            }
        }

        expect(found).toEqual([]);
    });
});
