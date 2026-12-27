import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { compileCommandArgumentMetadata } from '../commandArgumentMetadata';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { executeVersionedCommandBatch } from '../executeVersionedCommandBatch';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

type RetiredAction =
    | Extract<AppAction, { type: 'freezeTrack' }>
    | Extract<AppAction, { type: 'flattenTrack' }>
    | Extract<AppAction, { type: 'createCompGroup' }>
    | Extract<AppAction, { type: 'removeChordEvent' }>
    | Extract<AppAction, { type: 'setMidiOutput' }>
    | Extract<AppAction, { type: 'clearMidiOutput' }>
    | Extract<AppAction, { type: 'createAdjustmentLayer' }>;

const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

const RETIRED: readonly RetiredAction[] = [
    { type: 'freezeTrack', payload: { trackId: 'track-1' } },
    { type: 'flattenTrack', payload: { trackId: 'track-1' } },
    { type: 'createCompGroup', payload: { name: 'Vocal comp', trackIds: ['track-1', 'track-2'] } },
    { type: 'removeChordEvent', payload: { eventId: 'chord-1' } },
    { type: 'setMidiOutput', payload: { trackId: 'track-1', destinationTrackId: 'track-2' } },
    { type: 'clearMidiOutput', payload: { trackId: 'track-1' } },
    { type: 'createAdjustmentLayer', payload: { name: 'EQ Layer', effectType: 'eq' } },
];

const EXECUTABLE_CONTROL: Extract<AppAction, { type: 'disableTrack' }> = {
    type: 'disableTrack',
    payload: { trackId: 'track-1', disabled: true },
};

function serialize(action: RetiredAction | typeof EXECUTABLE_CONTROL): string {
    const metadata = compileCommandArgumentMetadata(action.payload, action.type);
    const envelope = createVersionedCommandEnvelope({
        action,
        applicationAssignedIds: [],
        availableDeviceVersions: {},
        expectedEffect: action.type,
        normalizedProjectRevision: 'revision-1',
        objectReferences: metadata.objectReferences,
        parameterUnits: metadata.parameterUnits,
        reason: `Execute ${action.type}`,
        time: metadata.time,
    });
    return serializeVersionedCommandEnvelope(envelope);
}

describe('a stored command naming a retired runtime action type', () => {
    it('parses an executable control built the same way, so the refusals below are not a broken fixture', () => {
        expect(parseVersionedCommandEnvelope(serialize(EXECUTABLE_CONTROL)).status).toBe('valid');
    });

    it.each(RETIRED.map((action) => [action.type, action] as const))(
        'is refused at the serialized boundary for %s',
        (_type, action) => {
            expect(parseVersionedCommandEnvelope(serialize(action))).toEqual({
                status: 'invalid',
                reason: NOT_DETERMINISTIC,
            });
        }
    );

    it.each(RETIRED.map((action) => [action.type, action] as const))(
        'is rejected by the batch executor without running an action for %s',
        async (_type, action) => {
            await expect(executeVersionedCommandBatch({ commands: [serialize(action)] })).resolves.toEqual({
                status: 'rejected',
                reason: NOT_DETERMINISTIC,
                actions: [],
            });
        }
    );
});
