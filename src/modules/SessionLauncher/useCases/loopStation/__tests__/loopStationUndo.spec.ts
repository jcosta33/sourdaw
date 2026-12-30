import { describe, it, expect, vi, beforeEach } from 'vitest';

import { loopStationStore, type LoopStationState } from '../../../stores/loopStationStore';
import { clearSlot } from '../clearSlot';
import { createSlot } from '../createSlot';
import { setFixedLoopLength } from '../setFixedLoopLength';
import { toggleArm } from '../toggleArm';
import { toggleSync } from '../toggleSync';

const { executeUserAppAction, pushUndoEntryMock } = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
    pushUndoEntryMock: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction,
    pushUndoEntry: pushUndoEntryMock,
    resetActionReplayAuthority: vi.fn(),
}));

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn(),
}));

vi.mock('../../../stores/loopStationStore', () => ({
    loopStationStore: loopStationStoreMock,
}));

vi.mock('../../../repositories/loopStationIdCounter/getNextSlotId', () => ({
    getNextSlotId: () => 'slot-new',
}));

function emptyLoopState(): LoopStationState {
    return {
        slots: [],
        sceneCount: 8,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    };
}

describe('loop station undo entries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('routes Create through the registered action with an explicit pad identity', async () => {
        loopStationStoreMock.value = emptyLoopState();
        await createSlot('track-1', 2, 3);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'editLoopStationSlot',
                payload: { kind: 'create', pad: { id: 'slot-new', trackId: 'track-1', row: 2, column: 3 } },
            },
            expect.objectContaining({ skipUndo: false, skipMacroRecording: true })
        );
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('does not dispatch Clear for a missing slot', async () => {
        loopStationStoreMock.value = emptyLoopState();
        await clearSlot('missing');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('setFixedLoopLength is a no-op (no undo) when the value is unchanged', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 8 };
        setFixedLoopLength(8);
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('setFixedLoopLength pushes undo when the value changes', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 4 };
        setFixedLoopLength(8);
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Set loop length');
    });

    it('toggleArm pushes undo with a direction-specific label', () => {
        loopStationStoreMock.value = emptyLoopState();
        toggleArm();
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Arm loop station');
    });

    it('toggleSync pushes undo with a direction-specific label', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), syncToTransport: true };
        toggleSync();
        expect(pushUndoEntryMock).toHaveBeenCalledTimes(1);
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Disable loop sync');
    });

    it('undo callback restores the previous fixedLoopLengthBars', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 4 };
        setFixedLoopLength(16);

        const [, undoFn] = pushUndoEntryMock.mock.calls[0]!;
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 16 };
        (undoFn as () => void)();
        const restored = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState | undefined;
        expect(restored?.fixedLoopLengthBars).toBe(4);
    });

    it('createSlot does not dispatch when no session is loaded', async () => {
        loopStationStoreMock.value = null;
        await createSlot('track-1', 0, 0);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('routes Clear through the action with the exact committed buffer it clears', async () => {
        loopStationStoreMock.value = {
            ...emptyLoopState(),
            slots: [
                {
                    id: 's1',
                    trackId: 't',
                    row: 0,
                    column: 0,
                    state: 'playing',
                    lengthBeats: 4,
                    audioBufferId: 'committed',
                    layers: [
                        {
                            id: 'committed',
                            layerIndex: 0,
                            recordedAt: '2026-12-10T12:00:00.000Z',
                            muted: false,
                            volume: 1,
                        },
                    ],
                    loopCount: 2,
                    volume: 1,
                    quantize: true,
                    fadeBeats: 0,
                },
            ],
        };
        await clearSlot('s1');
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'editLoopStationSlot',
                payload: { kind: 'clear', slotId: 's1', expectedBufferId: 'committed' },
            },
            expect.objectContaining({ skipUndo: false, skipMacroRecording: true })
        );
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('toggleArm does not push undo when no session is loaded', () => {
        loopStationStoreMock.value = null;
        toggleArm();
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('toggleArm uses a disarm label, and its undo/redo callbacks restore each direction', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), armed: true };
        toggleArm();
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Disarm loop station');

        const [, undoFn, redoFn] = pushUndoEntryMock.mock.calls[0]!;

        loopStationStoreMock.value = emptyLoopState();
        (undoFn as () => void)();
        const afterUndo = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState;
        expect(afterUndo.armed).toBe(true);

        loopStationStoreMock.value = emptyLoopState();
        (redoFn as () => void)();
        const afterRedo = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState;
        expect(afterRedo.armed).toBe(false);
    });

    it('toggleSync uses an enable label, and its undo/redo callbacks restore each direction', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), syncToTransport: false };
        toggleSync();
        expect(pushUndoEntryMock.mock.calls[0]![0]).toBe('Enable loop sync');

        const [, undoFn, redoFn] = pushUndoEntryMock.mock.calls[0]!;

        loopStationStoreMock.value = emptyLoopState();
        (undoFn as () => void)();
        const afterUndo = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState;
        expect(afterUndo.syncToTransport).toBe(false);

        loopStationStoreMock.value = emptyLoopState();
        (redoFn as () => void)();
        const afterRedo = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState;
        expect(afterRedo.syncToTransport).toBe(true);
    });

    it('setFixedLoopLength does not push undo when no session is loaded', () => {
        loopStationStoreMock.value = null;
        setFixedLoopLength(8);
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('redo callback re-applies the new fixedLoopLengthBars', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 4 };
        setFixedLoopLength(16);

        const [, , redoFn] = pushUndoEntryMock.mock.calls[0]!;
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 4 };
        (redoFn as () => void)();
        const restored = vi.mocked(loopStationStore.set).mock.lastCall?.[0] as LoopStationState;
        expect(restored.fixedLoopLengthBars).toBe(16);
    });

    it('clearSlot does not dispatch when no session is loaded', async () => {
        loopStationStoreMock.value = null;
        await clearSlot('s1');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
