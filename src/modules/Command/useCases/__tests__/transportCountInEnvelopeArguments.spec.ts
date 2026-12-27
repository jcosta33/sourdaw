import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { compileCommandArgumentMetadata } from '../commandArgumentMetadata';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { executeVersionedCommandBatch } from '../executeVersionedCommandBatch';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

/**
 * Count-in and pre-roll have no executable descriptor (#7980), so the versioned command route an agent's
 * command takes refuses every stored one before any handler runs: arguments the generated schema refuses,
 * such as a toggle stating no wanted state, as not allowlisted, and every other one as an operation with no
 * deterministic serialized form. Nothing is rounded, clamped, defaulted or written.
 */

const NOT_ALLOWLISTED = 'Command operation or arguments are not allowlisted';
const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

type Setting = {
    readonly bars: 'setCountInBars' | 'setPreRollBars';
    readonly toggle: 'toggleCountIn' | 'togglePreRoll';
    readonly readBars: () => number | undefined;
    readonly readEnabled: () => boolean | undefined;
};

const SETTINGS: readonly Setting[] = [
    {
        bars: 'setCountInBars',
        toggle: 'toggleCountIn',
        readBars: () => transportStore.value?.countInBars,
        readEnabled: () => transportStore.value?.countInEnabled,
    },
    {
        bars: 'setPreRollBars',
        toggle: 'togglePreRoll',
        readBars: () => transportStore.value?.preRollBars,
        readEnabled: () => transportStore.value?.preRollEnabled,
    },
];

function store(type: string, args: Record<string, unknown>): string {
    // The arguments are deliberately outside the typed payload: the envelope is data a provider supplied.
    const action = { type, payload: args } as AppAction;
    return serializeVersionedCommandEnvelope(
        createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: 'Change the count-in or pre-roll',
            normalizedProjectRevision: 'stored-revision',
            ...compileCommandArgumentMetadata(args, type),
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

describe('count-in and pre-roll envelope arguments', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, countInBars: 2, preRollBars: 3 });
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        transportStore.set(defaultTransportState);
    });

    describe.each(SETTINGS)('$bars', ({ bars, readBars }) => {
        it.each([2.5, 0, 9, -1, 1, 5, 8])('refuses %s bars as an unregistered operation', async (requested) => {
            const before = readBars();

            await expectRefused(store(bars, { bars: requested }), NOT_DETERMINISTIC);
            expect(readBars()).toBe(before);
        });
    });

    describe.each(SETTINGS)('$toggle', ({ toggle, readEnabled }) => {
        it('refuses arguments that state no wanted state as not allowlisted and flips nothing', async () => {
            const before = readEnabled();

            await expectRefused(store(toggle, {}), NOT_ALLOWLISTED);
            expect(readEnabled()).toBe(before);
        });

        it('refuses a stated state as an unregistered operation and sets nothing', async () => {
            const before = readEnabled();

            await expectRefused(store(toggle, { enabled: !before }), NOT_DETERMINISTIC);
            expect(readEnabled()).toBe(before);
        });
    });
});
