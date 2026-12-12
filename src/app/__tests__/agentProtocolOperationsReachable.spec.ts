import { describe, expect, it } from 'vitest';

import { getRuntimeActionTypes } from '#/modules/AiRuntime/useCases';
import { getExecutableCommandRegistrations } from '#/modules/Command/useCases';

import { getAgentProtocolManifest } from '../getAgentProtocolManifest';
import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

/**
 * Contracts whose operations are app action types by construction: `command` lists the executable
 * commands and `transform` lists the MIDI note-transform handlers. Every other contract names
 * something else (query kinds, discovery domains, device ids, brief verbs, provider and adapter
 * kinds, the receipt), so it is held only to the weaker rule that none of its operations reuses an
 * action type name it could not run.
 */
const ACTION_TYPE_CONTRACTS: readonly string[] = ['command', 'transform'];

type ProtocolManifest = ReturnType<typeof getAgentProtocolManifest>;

/** An action type exists when a production handler registers it or the AI runtime names it. */
function getKnownActionTypes(): ReadonlySet<string> {
    const handlerTypes = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }).flatMap((map) =>
        Object.keys(map)
    );
    return new Set([...handlerTypes, ...getRuntimeActionTypes()]);
}

type RunnableRegistration = Pick<ReturnType<typeof getExecutableCommandRegistrations>[number], 'discoverability'> & {
    readonly actionType: string;
};

/**
 * What an agent can run, read from neither contract under check: a visible executable registration
 * (the rule `agentProtocolHiddenCommands.spec.ts` applies) that the AI runtime vocabulary also
 * names. An interim-unsupported type has no executable registration, so it is already outside.
 */
function deriveRunnableNames(
    registrations: readonly RunnableRegistration[],
    runtimeTypes: ReadonlySet<string>
): ReadonlySet<string> {
    const visible = registrations.filter(({ discoverability }) => discoverability === 'visible');
    const runnable = visible.filter(({ actionType }) => runtimeTypes.has(actionType));
    return new Set(runnable.map(({ actionType }) => actionType));
}

function getAgentRunnableNames(): ReadonlySet<string> {
    return deriveRunnableNames(getExecutableCommandRegistrations(), new Set<string>(getRuntimeActionTypes()));
}

function buildContractManifest(contractId: string, operationNames: readonly string[]): ProtocolManifest {
    return [
        {
            id: contractId,
            owner: 'MIDI',
            schemaVersion: 1,
            capabilities: ['x'],
            operations: operationNames.map((name) => ({ name, version: '1', availability: 'available' })),
            availability: 'available',
            compatibility: {
                mode: 'discard-retired',
                behavior: 'x',
                canonicalProjectRequiresCommandReplay: false,
            },
        },
    ];
}

function buildTransformManifest(operationNames: readonly string[]): ProtocolManifest {
    return buildContractManifest('transform', operationNames);
}

function findUnrunnableOperations(
    manifest: ProtocolManifest,
    knownActionTypes: ReadonlySet<string>,
    runnable: ReadonlySet<string>
): readonly string[] {
    return manifest.flatMap((contract) => {
        const namesActionTypes = ACTION_TYPE_CONTRACTS.includes(contract.id);
        const unrunnable = contract.operations.filter(
            ({ name, availability }) =>
                availability === 'available' && (namesActionTypes || knownActionTypes.has(name)) && !runnable.has(name)
        );
        return unrunnable.map(
            ({ name }) =>
                `contract "${contract.id}" publishes operation "${name}" as available, but the agent cannot run it`
        );
    });
}

describe('agent protocol catalog operations the agent can run', () => {
    it('publishes no available operation that is an action type the agent cannot execute', () => {
        expect(
            findUnrunnableOperations(getAgentProtocolManifest(), getKnownActionTypes(), getAgentRunnableNames())
        ).toEqual([]);
    });

    it('holds the action-type contracts to real, non-empty operation lists of known action types', () => {
        const known = getKnownActionTypes();
        const manifest = getAgentProtocolManifest();

        for (const id of ACTION_TYPE_CONTRACTS) {
            const operations = manifest.find((contract) => contract.id === id)?.operations ?? [];
            expect(operations.length, `contract "${id}" publishes no operation`).toBeGreaterThan(0);
            expect(operations.map(({ name }) => name).filter((name) => !known.has(name))).toEqual([]);
        }
    });

    it('reports a contract and operation the agent cannot run', () => {
        const manifest = buildTransformManifest(['quantizeNotes', 'restoreMidiClipNotes']);

        expect(
            findUnrunnableOperations(
                manifest,
                new Set(['quantizeNotes', 'restoreMidiClipNotes']),
                new Set(['quantizeNotes'])
            )
        ).toEqual([
            'contract "transform" publishes operation "restoreMidiClipNotes" as available, but the agent cannot run it',
        ]);
    });

    it('reports unknown operations only for contracts that name action types', () => {
        const operationName = 'syntheticUnrunnableOperation';
        const manifest = [
            ...buildContractManifest('transform', [operationName]),
            ...buildContractManifest('query', [operationName]),
        ];

        expect(findUnrunnableOperations(manifest, new Set(), new Set())).toEqual([
            `contract "transform" publishes operation "${operationName}" as available, but the agent cannot run it`,
        ]);
    });

    it('treats a hidden registration as unrunnable even when the runtime names it', () => {
        const runtimeTypes = new Set(['quantizeNotes', 'restoreMidiClipNotes']);
        const runnable = deriveRunnableNames(
            [
                { actionType: 'quantizeNotes', discoverability: 'visible' },
                { actionType: 'restoreMidiClipNotes', discoverability: 'hidden' },
            ],
            runtimeTypes
        );

        expect(
            findUnrunnableOperations(
                buildTransformManifest(['quantizeNotes', 'restoreMidiClipNotes']),
                runtimeTypes,
                runnable
            )
        ).toEqual([
            'contract "transform" publishes operation "restoreMidiClipNotes" as available, but the agent cannot run it',
        ]);
    });

    it('treats a visible registration as unrunnable when the runtime does not name it', () => {
        const knownTypes = new Set(['quantizeNotes', 'restoreMidiClipNotes']);
        const runnable = deriveRunnableNames(
            [
                { actionType: 'quantizeNotes', discoverability: 'visible' },
                { actionType: 'restoreMidiClipNotes', discoverability: 'visible' },
            ],
            new Set(['quantizeNotes'])
        );

        expect(
            findUnrunnableOperations(
                buildTransformManifest(['quantizeNotes', 'restoreMidiClipNotes']),
                knownTypes,
                runnable
            )
        ).toEqual([
            'contract "transform" publishes operation "restoreMidiClipNotes" as available, but the agent cannot run it',
        ]);
    });
});
