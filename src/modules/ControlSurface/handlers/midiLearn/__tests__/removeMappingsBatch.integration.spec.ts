import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import {
    clearHandlerRegistry,
    registerHandlerMap,
    undoStore as undoHistoryStore,
    undoStepStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    executeUserAppActionBatch,
    redo,
    undo,
} from '#/modules/Command/useCases';

import { defaultMidiLearnState, midiLearnStore, type MidiMapping } from '../../../stores/midiLearnStore';
import { getControlSurfaceHandlers } from '../../../useCases/getControlSurfaceHandlers';

const mapping1: MidiMapping = {
    id: 'm1',
    channel: 0,
    cc: 71,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const mapping2: MidiMapping = {
    id: 'm2',
    channel: 0,
    cc: 72,
    targetType: 'trackGain',
    trackId: 'track-1',
    minValue: 0,
    maxValue: 1,
};

const mapping3: MidiMapping = {
    id: 'm3',
    channel: 1,
    cc: 74,
    targetType: 'trackPan',
    trackId: 'track-1',
    minValue: -50,
    maxValue: 50,
};

const collaboratorMapping: MidiMapping = {
    id: 'm-collab',
    channel: 2,
    cc: 90,
    targetType: 'trackGain',
    trackId: 'track-2',
    minValue: 0,
    maxValue: 1,
};

describe('removeMappings batch undo/redo — integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getControlSurfaceHandlers());
        clearUndoHistory();
        midiLearnStore.set({
            ...structuredClone(defaultMidiLearnState),
            mappings: [mapping1, mapping2, mapping3],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        midiLearnStore.set(structuredClone(defaultMidiLearnState));
    });

    it('executes grouped removal as one atomic undo step and replays undo and redo cleanly', async () => {
        await executeUserAppActionBatch(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'm1' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );

        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(undoStepStore.value?.pastSteps[0]?.label).toBe('Remove MIDI mappings');
        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await undo();

        expect(midiLearnStore.value?.mappings).toEqual([mapping1, mapping2, mapping3]);
        expect(undoStepStore.value?.pastSteps).toHaveLength(0);
        expect(undoStepStore.value?.futureSteps).toHaveLength(1);

        await redo();

        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);
        expect(undoStepStore.value?.pastSteps).toHaveLength(1);
        expect(undoStepStore.value?.futureSteps).toHaveLength(0);
    });

    it('admits multi-removal batch with requireCompensation: true', async () => {
        const result = await executeAppActionBatch(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'm1' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
            ],
            { requireCompensation: true, groupLabel: 'Remove MIDI mappings' }
        );

        expect(result.status).toBe('committed');
        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);
    });

    it('executes, undoes, and redoes a mixed restoreMidiLearnMappings and removeMidiMapping batch', async () => {
        const result = await executeAppActionBatch(
            [
                {
                    type: 'restoreMidiLearnMappings',
                    payload: {
                        expected: { mappings: [mapping1, mapping2, mapping3] },
                        replacement: { mappings: [mapping2, mapping3] },
                    },
                },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
            ],
            { groupId: 'mixed-batch', groupLabel: 'Restore and remove', requireCompensation: true }
        );

        expect(result.status).toBe('committed');
        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);

        await undo();
        expect(midiLearnStore.value?.mappings).toEqual([mapping1, mapping2, mapping3]);

        await redo();
        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);
    });

    it('preserves a diverged collaborator edit on undo without overwriting it', async () => {
        await executeUserAppActionBatch(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'm1' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );
        expect(midiLearnStore.value?.mappings).toEqual([mapping3]);

        midiLearnStore.set({
            ...structuredClone(defaultMidiLearnState),
            mappings: [collaboratorMapping],
        });

        await undo();

        expect(midiLearnStore.value?.mappings).toEqual([collaboratorMapping]);
    });
});
