import { describe, expect, it } from 'vitest';

import { type Track } from '../../../../models/TrackViewTypes';
import { getBlockHeight, layoutRouting } from '../routingLayout';
import { buildRoutingModel } from '../routingModel';

const track = (over: Partial<Track> & Pick<Track, 'id' | 'kind'>): Track => ({
    name: over.id,
    color: '#888',
    sends: [],
    outputId: 'master',
    parentId: null,
    hidden: false,
    collapsed: false,
    ...over,
});

const sources = (count: number): Track[] =>
    Array.from({ length: count }, (_, position) => track({ id: `source-${String(position)}`, kind: 'audio' }));

const buses = (count: number): Track[] =>
    Array.from({ length: count }, (_, position) => track({ id: `bus-${String(position)}`, kind: 'bus' }));

const layout = (tracks: Track[]) =>
    layoutRouting({
        model: buildRoutingModel(tracks),
        width: 930,
        height: 250,
        measure: (text) => text.length * 6,
    });

describe('layoutRouting', () => {
    it('shares the width between the columns and stands the bus lines 17 apart at the right', () => {
        const result = layout([...sources(3), ...buses(2)]);

        expect(result.width).toBe(930);
        expect(result.step).toBeCloseTo((930 - 112 - 14 - 12 - 2 * 17 - 6) / 2.5);
        expect((result.lineX.get('bus-0') ?? 0) - (result.lineX.get('bus-1') ?? 0)).toBe(17);
    });

    it('keeps columns 20.5 apart and widens past the panel when there are too many', () => {
        const result = layout(sources(60));

        expect(result.step).toBe(20.5);
        expect(result.width).toBeGreaterThan(930);
    });

    it('keeps rails 18 high and grows past the panel when there are too many buses', () => {
        const result = layout([...sources(1), ...buses(20)]);

        expect(result.rail).toBe(18);
        expect(result.height).toBeGreaterThan(250);
    });

    it('caps a rail at 96', () => {
        expect(layout([...sources(2), ...buses(1)]).rail).toBe(96);
    });

    it('leaves 8 more between the columns of different folders', () => {
        const result = layout([
            track({ id: 'group', kind: 'folder' }),
            track({ id: 'first', kind: 'audio', parentId: 'group' }),
            track({ id: 'second', kind: 'audio', parentId: 'group' }),
            track({ id: 'third', kind: 'audio' }),
        ]);
        const x = (id: string): number => result.lineX.get(id) ?? 0;

        expect(x('third') - x('second')).toBeCloseTo(result.step + 8);
        expect(x('second') - x('first')).toBeCloseTo(result.step);
    });

    it('cuts a name that does not fit and ends it in an ellipsis', () => {
        const result = layout([track({ id: 'long', kind: 'audio', name: 'A very long track name indeed, again' })]);

        expect(result.names.get('long')).toBe('A very long track name i…');
    });
});

describe('getBlockHeight', () => {
    it('covers −30 to 0 dB between a sliver and the rail', () => {
        expect(getBlockHeight(1, 40)).toBe(35);
        expect(getBlockHeight(10 ** (-15 / 20), 40)).toBeCloseTo(17.5);
        expect(getBlockHeight(10 ** (-60 / 20), 40)).toBe(3);
        expect(getBlockHeight(1, 96)).toBe(56);
    });
});
