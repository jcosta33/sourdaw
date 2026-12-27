import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type ToolSchema } from '../../../models/ToolDefinitions';
import { getPlanningProviderToolSchemas } from '../../getPlanningProviderToolSchemas';
import { projectPlanningProviderToolSchemas } from '../../projectPlanningProviderToolSchemas';
import { decodeHostedProposalWireCall } from '../decodeHostedProposalWireCall';
import { generateToolPlanningOutcome } from '../inference';

registerDeviceEnginePorts();

const mocks = vi.hoisted(() => ({
    generateCloudToolCalls: vi.fn(),
    getCloudProviderInfo: vi.fn(),
    usesStrictCloudToolSchemas: vi.fn(),
}));

vi.mock('../backendResolution/getBackendChain', () => ({
    getBackendChain: () => ['cloud' as const],
}));

vi.mock('../../../repositories/cloudLlm/cloudInference/generateCloudToolCalls', () => ({
    generateCloudToolCalls: mocks.generateCloudToolCalls,
}));

vi.mock('../../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: mocks.getCloudProviderInfo,
}));

vi.mock('../../../repositories/cloudLlm/usesStrictCloudToolSchemas', () => ({
    usesStrictCloudToolSchemas: mocks.usesStrictCloudToolSchemas,
}));

function pendingSchemas(): ToolSchema[] {
    return projectPlanningProviderToolSchemas(getPlanningProviderToolSchemas(), 'planning', undefined, 'pending');
}

describe('decodeHostedProposalWireCall pending empty-object proposal schema', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        mocks.getCloudProviderInfo.mockReturnValue({
            provider: 'openai',
            model: 'hosted-model',
            baseUrl: 'https://api.openai.com/v1',
            authentication: 'api-key',
        });
        mocks.usesStrictCloudToolSchemas.mockReturnValue(true);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('preserves an empty pending command.batch.propose call and rejects non-empty arguments', () => {
        const proposalSchema = pendingSchemas().find((schema) => schema.function.name === 'command.batch.propose');
        expect(proposalSchema).toBeDefined();

        const emptyCall = { id: 'propose-pending', name: 'command.batch.propose', arguments: {} };
        expect(decodeHostedProposalWireCall(emptyCall, proposalSchema!)).toEqual(emptyCall);

        expect(
            decodeHostedProposalWireCall(
                { id: 'propose-commands', name: 'command.batch.propose', arguments: { commands: [] } },
                proposalSchema!
            )
        ).toBeNull();
        expect(
            decodeHostedProposalWireCall(
                { id: 'propose-extra', name: 'command.batch.propose', arguments: { extra: true } },
                proposalSchema!
            )
        ).toBeNull();
    });

    it('lets a strict hosted reply carrying selectCreativeInterpretation and empty command.batch.propose pass generateToolPlanningOutcome', async () => {
        const schemas = pendingSchemas();
        const intakeSchema: ToolSchema = {
            type: 'function',
            function: {
                name: 'selectCreativeInterpretation',
                description: 'Select creative interpretation.',
                parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
            },
        };
        const calls = [
            { id: 'intake-1', name: 'selectCreativeInterpretation', arguments: {} },
            { id: 'propose-1', name: 'command.batch.propose', arguments: {} },
        ];
        mocks.generateCloudToolCalls.mockResolvedValue({
            providerRequestId: null,
            calls,
            strictToolSchemas: true,
            usage: null,
        });

        const outcome = await generateToolPlanningOutcome('system', 'Make the bass warmer', [...schemas, intakeSchema]);

        expect(outcome).toMatchObject({
            status: 'complete',
            toolCalls: calls,
        });
    });
});
