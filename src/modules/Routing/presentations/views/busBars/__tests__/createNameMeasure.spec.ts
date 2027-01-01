import { describe, expect, it, vi } from 'vitest';

import { type Track } from '../../../../models/TrackViewTypes';
import { createNameMeasure } from '../createNameMeasure';
import { layoutRouting } from '../routingLayout';
import { buildRoutingModel } from '../routingModel';

const track = (id: string): Track => ({
    id,
    name: id,
    kind: 'audio',
    color: '#888',
    sends: [],
    outputId: 'master',
    parentId: null,
    hidden: false,
    collapsed: false,
});

const layoutAt = (fontRevision: number) =>
    layoutRouting({
        model: buildRoutingModel([track('Kick'), track('Snare')]),
        width: 930,
        height: 250,
        measure: createNameMeasure(fontRevision),
    });

describe('createNameMeasure', () => {
    it('measures a name once until the font revision changes', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas context');
        }
        const measureText = vi.spyOn(context, 'measureText');

        layoutAt(1);
        expect(measureText.mock.calls).toEqual([['Kick'], ['Snare']]);

        layoutAt(1);
        expect(measureText).toHaveBeenCalledTimes(2);

        layoutAt(2);
        expect(measureText).toHaveBeenCalledTimes(4);
    });
});
