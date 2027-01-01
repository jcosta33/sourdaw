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

    it('changes runtime controls without adding project history', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 4 };
        setFixedLoopLength(8);
        expect(loopStationStore.set).toHaveBeenLastCalledWith(expect.objectContaining({ fixedLoopLengthBars: 8 }));

        loopStationStoreMock.value = emptyLoopState();
        toggleArm();
        expect(loopStationStore.set).toHaveBeenLastCalledWith(expect.objectContaining({ armed: true }));
        toggleSync();
        expect(loopStationStore.set).toHaveBeenLastCalledWith(expect.objectContaining({ syncToTransport: false }));
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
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

    it('changes armed and sync runtime state in the opposite direction', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), armed: true, syncToTransport: false };
        toggleArm();
        expect(loopStationStore.set).toHaveBeenLastCalledWith(expect.objectContaining({ armed: false }));
        toggleSync();
        expect(loopStationStore.set).toHaveBeenLastCalledWith(expect.objectContaining({ syncToTransport: true }));
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('setFixedLoopLength does not push undo when no session is loaded', () => {
        loopStationStoreMock.value = null;
        setFixedLoopLength(8);
        expect(pushUndoEntryMock).not.toHaveBeenCalled();
    });

    it('clearSlot does not dispatch when no session is loaded', async () => {
        loopStationStoreMock.value = null;
        await clearSlot('s1');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
