import { describe, expect, it } from 'vitest';

import { createPlannedDuplicate } from '../../handlers/plannedTrackConstruction';
import { applyDuplicatedTrackFields } from '../DuplicatedTrackFields';
import { createTrack } from '../Track';

const emptyCopies = {
    devices: [],
    midiFx: [],
    alternatives: [],
    activeAlternativeId: 'alt-copy',
};

describe('applyDuplicatedTrackFields', () => {
    it('copies a taller source height onto a base track with default height', () => {
        const base = createTrack({ id: 'copy', name: 'Base', kind: 'audio', gain: 0.8, color: '#000000' });
        const source = {
            ...createTrack({ id: 'src', name: 'Source', kind: 'audio', gain: 0.8, color: '#112233' }),
            height: 160,
        };

        const result = applyDuplicatedTrackFields(base, source, emptyCopies);

        expect(result.height).toBe(160);
    });

    it('copies a shorter source height onto a base track with default height', () => {
        const base = createTrack({ id: 'copy', name: 'Base', kind: 'audio', gain: 0.8, color: '#000000' });
        const source = {
            ...createTrack({ id: 'src', name: 'Source', kind: 'audio', gain: 0.8, color: '#112233' }),
            height: 48,
        };

        const result = applyDuplicatedTrackFields(base, source, emptyCopies);

        expect(result.height).toBe(48);
    });

    it('preserves non-copied base fields', () => {
        const base = {
            ...createTrack({ id: 'copy', name: 'Base', kind: 'audio', gain: 0.8, color: '#000000' }),
            muted: false,
            soloed: false,
            armed: false,
        };
        const source = {
            ...createTrack({ id: 'src', name: 'Source', kind: 'audio', gain: 0.5, color: '#112233' }),
            muted: true,
            soloed: true,
            armed: true,
            height: 160,
        };

        const result = applyDuplicatedTrackFields(base, source, emptyCopies);

        expect(result.id).toBe('copy');
        expect(result.name).toBe('Base');
        expect(result.muted).toBe(false);
        expect(result.soloed).toBe(false);
        expect(result.armed).toBe(false);
        expect(result.height).toBe(160);
    });
});

describe('createPlannedDuplicate', () => {
    it('preserves source height on a planned duplicate for a non-master track', () => {
        const source = {
            ...createTrack({ id: 'src', name: 'Lead', kind: 'audio', gain: 0.75, color: '#112233' }),
            height: 160,
        };

        const planned = createPlannedDuplicate(source, 'dup-1');

        expect(planned).not.toBeNull();
        expect(planned?.height).toBe(160);
    });
});
