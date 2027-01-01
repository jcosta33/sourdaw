import { describe, expect, it } from 'vitest';

import {
    type CommittedLoopSlot,
    isCommittedLoopSlot,
    readCommittedLoopStation,
} from '../loopStationProjectData';

function slotWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'slot-1',
        trackId: 'track-1',
        row: 0,
        column: 0,
        lengthBeats: 4,
        audioBufferId: 'layer-1',
        layers: [
            {
                id: 'layer-1',
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
                muted: false,
                volume: 1,
            },
        ],
        volume: 1,
        quantize: true,
        fadeBeats: 0,
        ...overrides,
    };
}

describe('loopStationProjectData', () => {
    it('accepts omitted recordedBeatsPerBar for legacy loops', () => {
        const slot = slotWith();

        expect(isCommittedLoopSlot(slot)).toBe(true);
        expect(readCommittedLoopStation({ slots: [slot] })).toEqual({
            slots: [slot as CommittedLoopSlot],
        });
    });

    it.each([null, 3, 2.5, 4])('accepts valid recordedBeatsPerBar (%s)', (recordedBeatsPerBar) => {
        const slot = slotWith({ recordedBeatsPerBar });

        expect(isCommittedLoopSlot(slot)).toBe(true);
        expect(readCommittedLoopStation({ slots: [slot] })).toEqual({
            slots: [slot as CommittedLoopSlot],
        });
    });

    it.each([undefined, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, '3', true, {}])(
        'rejects invalid recordedBeatsPerBar (%s)',
        (recordedBeatsPerBar) => {
            const slot = slotWith({ recordedBeatsPerBar });

            expect(isCommittedLoopSlot(slot)).toBe(false);
            expect(() => readCommittedLoopStation({ slots: [slot] })).toThrow(
                'Invalid committed Loop Station project data'
            );
        }
    );
});
