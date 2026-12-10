import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { chordTrackStore } from '#/modules/MIDI/stores';
import { getChordTrackHandlers } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { compileCommandArgumentMetadata } from '../commandArgumentMetadata';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { executeVersionedCommandBatch } from '../executeVersionedCommandBatch';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

/**
 * A stored chord-track toggle states the wanted state. Only a payload-less action flips, and that form never
 * reaches the versioned command route, so arguments stating no state are refused before any handler runs.
 */

const NOT_ALLOWLISTED = 'Command operation or arguments are not allowlisted';

const BASE_CHORDS = {
    enabled: true,
    events: [{ id: 'c-1', beat: 0, root: 0, quality: 'major' as const, duration: 4 }],
};

function store(args: Record<string, unknown>): string {
    // The arguments are deliberately outside the typed payload: the envelope is data a provider supplied.
    const action = { type: 'toggleChordTrack', payload: args } as AppAction;
    return serializeVersionedCommandEnvelope(
        createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: 'Turn the chord track on or off',
            normalizedProjectRevision: commandProjectRevisionPort.capture(),
            ...compileCommandArgumentMetadata(args, 'toggleChordTrack'),
            reason: 'Envelope argument refusal',
        })
    );
}

describe('chord-track toggle envelope arguments', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getChordTrackHandlers());
        clearUndoHistory();
        chordTrackStore.set(structuredClone(BASE_CHORDS));
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
    });

    it('refuses arguments that state no wanted state as not allowlisted and flips nothing', async () => {
        const serialized = store({});

        expect(parseVersionedCommandEnvelope(serialized)).toEqual({ status: 'invalid', reason: NOT_ALLOWLISTED });
        await expect(executeVersionedCommandBatch({ commands: [serialized] })).resolves.toEqual({
            status: 'rejected',
            reason: NOT_ALLOWLISTED,
            actions: [],
        });
        expect(undoStore.value?.past).toEqual([]);
        expect(chordTrackStore.value).toEqual(BASE_CHORDS);
    });

    it('parses and executes a stated wanted state', async () => {
        const serialized = store({ enabled: false });

        expect(parseVersionedCommandEnvelope(serialized)).toMatchObject({ status: 'valid' });
        await expect(executeVersionedCommandBatch({ commands: [serialized] })).resolves.toMatchObject({
            status: 'committed',
        });
        expect(chordTrackStore.value).toEqual({ ...BASE_CHORDS, enabled: false });
        expect(undoStore.value?.past).toHaveLength(1);
    });
});
