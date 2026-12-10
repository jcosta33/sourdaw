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

/**
 * What an agent can run, read from neither contract under check: a visible executable registration
 * (the rule `agentProtocolHiddenCommands.spec.ts` applies) that the AI runtime vocabulary also
 * names. An interim-unsupported type has no executable registration, so it is already outside.
 */
function getAgentRunnableNames(): ReadonlySet<string> {
    const runtimeTypes = new Set<string>(getRuntimeActionTypes());
    const visible = getExecutableCommandRegistrations().filter(({ discoverability }) => discoverability === 'visible');
    const runnable = visible.filter(({ actionType }) => runtimeTypes.has(actionType));
    return new Set(runnable.map(({ actionType }) => actionType));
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
        const manifest = [
            {
                id: 'transform',
                owner: 'MIDI',
                schemaVersion: 1,
                capabilities: ['x'],
                operations: [
                    { name: 'quantizeNotes', version: '1', availability: 'available' },
                    { name: 'restoreMidiClipNotes', version: '1', availability: 'available' },
                ],
                availability: 'available',
                compatibility: {
                    mode: 'discard-retired' as const,
                    behavior: 'x',
                    canonicalProjectRequiresCommandReplay: false as const,
                },
            },
        ];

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
});
