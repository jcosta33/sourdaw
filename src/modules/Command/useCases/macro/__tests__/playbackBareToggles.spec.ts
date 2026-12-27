import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { getChordTrackHandlers } from '#/modules/MIDI/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, getTransportHandlers } from '#/modules/Transport/useCases';

import { type Macro } from '../../../models/Macro';
import { clearHandlerRegistry, registerHandlerMap } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { clearUndoHistory } from '../../clearUndoHistory';
import { executeAppAction } from '../../executeAppAction';
import { redo } from '../../redo';
import { undo } from '../../undo';
import { playMacro } from '../playback';
import { startMacroRecording } from '../recording/startMacroRecording';
import { stopMacroRecording } from '../recording/stopMacroRecording';

const STORAGE_KEY = 'sourdaw:macros';

function saveMacro(actions: Macro['actions']): string {
    macroStore.set({
        macros: [{ id: 'bare-toggle-macro', name: 'Bare toggles', actions, createdAt: 0 }],
        recording: false,
        currentRecording: [],
    });
    return 'bare-toggle-macro';
}

describe('macro replay of payload-less toggles', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        localStorage.removeItem(STORAGE_KEY);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearUndoHistory();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getChordTrackHandlers());
        transportStore.set(defaultTransportState);
        chordTrackStore.set({ enabled: false, events: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        localStorage.removeItem(STORAGE_KEY);
        configureAutomergeStoragePort(null);
        transportStore.set(defaultTransportState);
    });

    it.each([
        { type: 'toggleCountIn', key: 'countInEnabled' },
        { type: 'togglePreRoll', key: 'preRollEnabled' },
    ] as const)('flips $type from a saved bare action, then undoes and redoes it', async ({ type, key }) => {
        const id = saveMacro([{ type }]);

        await playMacro(id);
        expect(transportStore.value?.[key]).toBe(true);

        await playMacro(id);
        expect(transportStore.value?.[key]).toBe(false);

        await playMacro(id);
        expect(transportStore.value?.[key]).toBe(true);
        await undo();
        expect(transportStore.value?.[key]).toBe(false);
        await redo();
        expect(transportStore.value?.[key]).toBe(true);
    });

    it('flips the chord track from a saved bare action, then undoes and redoes it', async () => {
        const id = saveMacro([{ type: 'toggleChordTrack' }]);

        await playMacro(id);
        expect(chordTrackStore.value?.enabled).toBe(true);

        await undo();
        expect(chordTrackStore.value?.enabled).toBe(false);
        await redo();
        expect(chordTrackStore.value?.enabled).toBe(true);
    });

    it('records a bare dispatch with its flip pinned, so a replay does not depend on later state', async () => {
        startMacroRecording();
        await executeAppAction({ type: 'toggleCountIn' });
        stopMacroRecording('Count-in flip');
        expect(transportStore.value?.countInEnabled).toBe(true);

        const macro = macroStore.value?.macros[0];
        expect(macro?.actions).toEqual([{ type: 'toggleCountIn', payload: { enabled: true } }]);

        transportStore.set({ ...defaultTransportState, countInEnabled: true });
        await playMacro(macro?.id ?? '');
        expect(transportStore.value?.countInEnabled).toBe(true);
    });
});
