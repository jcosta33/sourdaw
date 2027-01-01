import { describe, expect, it } from 'vitest';

import { describeLoopSlotCell, type LoopSlotCellDescription } from '../describeLoopSlotCell';

import type { LoopLayer, LoopSlot, LoopSlotState } from '../../../stores/loopStationStore';

const layer: LoopLayer = { id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

function slotIn(state: LoopSlotState, overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id: 'slot',
        trackId: 'track',
        row: 0,
        column: 0,
        state,
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0,
        ...overrides,
    };
}

type StateCase = { slot: LoopSlot; shows: LoopSlotCellDescription };

const recorded = { lengthBeats: 4, layers: [layer] };

const STATE_CASES: Record<LoopSlotState, StateCase> = {
    empty: {
        slot: slotIn('empty'),
        shows: {
            word: 'Empty',
            tint: 'none',
            disc: { action: 'play', disabled: true, ring: 'none', sound: 'none', turns: false },
            recordKey: { word: 'Record', disabled: false, disabledReason: null },
            canUndo: false,
            hasMore: false,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: '',
        },
    },
    waiting: {
        slot: slotIn('waiting'),
        shows: {
            word: 'Waiting',
            tint: 'none',
            disc: { action: 'stop', disabled: false, ring: 'dashed', sound: 'none', turns: false },
            recordKey: { word: 'Finish', disabled: false, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: '',
        },
    },
    queuedRecord: {
        slot: slotIn('queuedRecord'),
        shows: {
            word: 'Record queued',
            tint: 'none',
            disc: { action: 'stop', disabled: false, ring: 'dashed', sound: 'none', turns: false },
            recordKey: { word: 'Record', disabled: true, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: '',
        },
    },
    recording: {
        slot: slotIn('recording'),
        shows: {
            word: 'Recording',
            tint: 'record',
            disc: { action: 'stop', disabled: false, ring: 'solid', sound: 'none', turns: false },
            recordKey: { word: 'Finish', disabled: false, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: 'First pass',
        },
    },
    queuedFinish: {
        slot: slotIn('queuedFinish'),
        shows: {
            word: 'Finish queued',
            tint: 'record',
            disc: { action: 'stop', disabled: false, ring: 'solid', sound: 'none', turns: false },
            recordKey: { word: 'Finish', disabled: true, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: '',
        },
    },
    finishing: {
        slot: slotIn('finishing'),
        shows: {
            word: 'Finishing',
            tint: 'record',
            disc: { action: 'stop', disabled: false, ring: 'solid', sound: 'none', turns: false },
            recordKey: { word: 'Finish', disabled: true, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'none',
            thirdLine: '',
        },
    },
    ready: {
        slot: slotIn('ready', recorded),
        shows: {
            word: 'Ready',
            tint: 'none',
            disc: { action: 'play', disabled: false, ring: 'none', sound: 'stopped', turns: false },
            recordKey: { word: 'Overdub', disabled: true, disabledReason: null },
            canUndo: true,
            hasMore: true,
            menuOffersStop: true,
            secondLine: 'length',
            thirdLine: '1 layer',
        },
    },
    overdubbing: {
        slot: slotIn('overdubbing', { ...recorded, overdubHistory: 'pending' }),
        shows: {
            word: 'Dubbing',
            tint: 'record',
            disc: { action: 'stop', disabled: false, ring: 'thin', sound: 'playing', turns: false },
            recordKey: { word: 'Finish', disabled: false, disabledReason: null },
            canUndo: false,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'position',
            thirdLine: '1 layer',
        },
    },
    playing: {
        slot: slotIn('playing', recorded),
        shows: {
            word: 'Playing',
            tint: 'playing',
            disc: { action: 'stop', disabled: false, ring: 'none', sound: 'playing', turns: true },
            recordKey: { word: 'Overdub', disabled: false, disabledReason: null },
            canUndo: true,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'progress',
            thirdLine: '1 layer',
        },
    },
    stopped: {
        slot: slotIn('stopped', recorded),
        shows: {
            word: 'Stopped',
            tint: 'none',
            disc: { action: 'play', disabled: false, ring: 'none', sound: 'stopped', turns: false },
            recordKey: { word: 'Overdub', disabled: false, disabledReason: null },
            canUndo: true,
            hasMore: true,
            menuOffersStop: false,
            secondLine: 'length',
            thirdLine: '1 layer',
        },
    },
};

describe('describeLoopSlotCell', () => {
    it.each(Object.entries(STATE_CASES))('shows the %s state', (_state, { slot, shows }) => {
        expect(describeLoopSlotCell(slot, 'ready')).toEqual(shows);
    });

    it('asks for an armed track before a first capture', () => {
        expect(describeLoopSlotCell(slotIn('empty'), 'unarmed').recordKey).toEqual({
            word: 'Record',
            disabled: true,
            disabledReason: 'Arm the track to record',
        });
    });

    it('explains that loops record from audio tracks on an empty non-audio slot', () => {
        expect(describeLoopSlotCell(slotIn('empty'), 'notAudio').recordKey).toEqual({
            word: 'Record',
            disabled: true,
            disabledReason: 'Loops record from audio tracks',
        });
    });

    it.each(['waiting', 'recording'] as const)('finishes a %s take on an unarmed track', (state) => {
        expect(describeLoopSlotCell(slotIn(state), 'unarmed').recordKey).toEqual({
            word: 'Finish',
            disabled: false,
            disabledReason: null,
        });
    });

    it('leaves the Overdub key of a recorded loop pressable on an unarmed track', () => {
        expect(describeLoopSlotCell(slotIn('stopped', recorded), 'unarmed').recordKey).toEqual({
            word: 'Overdub',
            disabled: false,
            disabledReason: null,
        });
    });

    it.each(['queuedRecord', 'ready'] as const)('does not blame arming for a %s key', (state) => {
        expect(describeLoopSlotCell(slotIn(state), 'unarmed').recordKey.disabledReason).toBeNull();
    });

    it.each([
        { name: 'recorded (stopped)', slot: slotIn('stopped', recorded) },
        { name: 'waiting', slot: slotIn('waiting') },
        { name: 'recording', slot: slotIn('recording') },
        { name: 'queuedRecord', slot: slotIn('queuedRecord') },
        { name: 'ready', slot: slotIn('ready', recorded) },
    ])('sets no disabled reason for a $name slot on a non-audio track', ({ slot }) => {
        expect(describeLoopSlotCell(slot, 'notAudio').recordKey.disabledReason).toBeNull();
    });

    it('counts layers', () => {
        const slot = slotIn('stopped', { lengthBeats: 4, layers: [layer, layer, layer] });

        expect(describeLoopSlotCell(slot, 'ready').thirdLine).toBe('3 layers');
    });

    it.each([
        { history: 'pending', mixed: false, canUndo: false },
        { history: 'redo', mixed: false, canUndo: false },
        { history: 'undo', mixed: true, canUndo: true },
        { history: undefined, mixed: true, canUndo: false },
        { history: undefined, mixed: false, canUndo: true },
    ] as const)('offers Undo: $canUndo (history $history, mixed $mixed)', ({ history, mixed, canUndo }) => {
        const top: LoopLayer = mixed ? { ...layer, mixedOverdub: true } : layer;
        const slot = slotIn('stopped', { lengthBeats: 4, layers: [top], overdubHistory: history });

        expect(describeLoopSlotCell(slot, 'ready').canUndo).toBe(canUndo);
    });
});
