import { getCommandProtocolContracts } from '#/modules/Command/useCases';

import { getMidiNoteTransformHandlers } from './getMidiNoteTransformHandlers';

export const MIDI_TRANSFORM_SCHEMA_VERSION = 1 as const;

/**
 * The handler map registers every note transform for the UI, the batch route and the internal
 * restores, but the catalog publishes only what an agent can run: the operations the `command`
 * contract advertises. A registered handler the agent cannot reach is omitted rather than marked
 * unavailable, because the contract has no status for "exists for another caller".
 */
function getAgentRunnableTransformNames(): readonly string[] {
    const advertised = new Set(getCommandProtocolContracts().command.operations.map(({ name }) => name));
    return Object.keys(getMidiNoteTransformHandlers()).filter((name) => advertised.has(name));
}

export function getMidiTransformProtocolContract() {
    return {
        id: 'transform' as const,
        owner: 'MIDI' as const,
        schemaVersion: MIDI_TRANSFORM_SCHEMA_VERSION,
        capabilities: ['guarded-note-snapshots', 'atomic-undo-redo', 'articulation-preservation'] as const,
        operations: getAgentRunnableTransformNames().map((name) => ({
            name,
            version: '1',
            availability: 'available' as const,
        })),
        availability: 'available' as const,
        compatibility: {
            mode: 'discard-retired' as const,
            behavior: 'Persist transformed note state; reject stale guards and discard retired replay actions.',
            canonicalProjectRequiresCommandReplay: false as const,
        },
    };
}
