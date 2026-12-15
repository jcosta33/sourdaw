import { getAiRuntimeProtocolContracts } from '#/modules/AiRuntime/useCases';
import { getDeviceManifestProtocolContract } from '#/modules/Arrangement/useCases';
import { getCommandProtocolContracts } from '#/modules/Command/useCases';
import { getMidiTransformProtocolContract } from '#/modules/MIDI/useCases';
import { getProjectProtocolContracts } from '#/modules/Project/useCases';

type AgentProtocolContract = {
    id: string;
    owner: string;
    schemaVersion: number;
    capabilities: readonly string[];
    operations: ReadonlyArray<{
        name: string;
        version: string;
        availability: string;
    }>;
    availability: string;
    compatibility: {
        mode: 'migrate' | 'read-only-preserve' | 'reject-unsupported' | 'discard-retired';
        behavior: string;
        canonicalProjectRequiresCommandReplay: false;
    };
};

/**
 * MIDI registers every note transform handler for the UI, the batch route and the internal restores,
 * but the catalog publishes only what an agent can run: the operations the `command` contract
 * advertises. A handler the agent cannot reach is omitted rather than marked unavailable, because the
 * contract has no status for "exists for another caller".
 */
function getAgentRunnableTransformContract(
    transform: AgentProtocolContract,
    command: AgentProtocolContract
): AgentProtocolContract {
    return {
        ...transform,
        operations: transform.operations.filter(({ name }) =>
            command.operations.some((advertised) => advertised.name === name)
        ),
    };
}

export function getAgentProtocolManifest(): readonly AgentProtocolContract[] {
    const command = getCommandProtocolContracts();
    const project = getProjectProtocolContracts();
    const aiRuntime = getAiRuntimeProtocolContracts();

    return [
        command.command,
        project.query,
        project.discovery,
        command.receipt,
        aiRuntime.providerProtocol,
        getDeviceManifestProtocolContract(),
        project.productionBrief,
        getAgentRunnableTransformContract(getMidiTransformProtocolContract(), command.command),
        aiRuntime.externalAdapter,
    ];
}
