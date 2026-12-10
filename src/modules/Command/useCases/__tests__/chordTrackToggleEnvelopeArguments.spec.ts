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
 * The chord-track toggle has no executable descriptor (#7980), so the versioned command route an agent's
 * command takes refuses every stored one before any handler runs: arguments stating no wanted state as not
 * allowlisted, and a stated state as an operation with no deterministic serialized form. Nothing is written.
 */

const NOT_ALLOWLISTED = 'Command operation or arguments are not allowlisted';
const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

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

/** Expects the stored command refused at the parse boundary and by the batch route, recording no undo entry. */
async function expectRefused(serialized: string, reason: string): Promise<void> {
    expect(parseVersionedCommandEnvelope(serialized)).toEqual({ status: 'invalid', reason });
    await expect(executeVersionedCommandBatch({ commands: [serialized] })).resolves.toEqual({
        status: 'rejected',
        reason,
        actions: [],
    });
    expect(undoStore.value?.past).toEqual([]);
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
        await expectRefused(store({}), NOT_ALLOWLISTED);
        expect(chordTrackStore.value).toEqual(BASE_CHORDS);
    });

    it('refuses a stated wanted state as an unregistered operation and sets nothing', async () => {
        await expectRefused(store({ enabled: false }), NOT_DETERMINISTIC);
        expect(chordTrackStore.value).toEqual(BASE_CHORDS);
    });
});
