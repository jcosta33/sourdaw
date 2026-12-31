import { describe, expect, it } from 'vitest';

import { type Track } from '../../../../models/TrackViewTypes';
import { canPinNames, getBlockHeight, getFolderRowTop, layoutInPanel, layoutRouting } from '../routingLayout';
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

const SIXTEEN_CHARACTERS = 'abcdefghijklmnop';
const LONG_NAME = 'abcdefghijklmnopqrstuvwx';

/** The tracks with the one at `position` renamed. */
const renamed = (tracks: Track[], position: number, name: string): Track[] => {
    const result = [...tracks];
    result.splice(position, 1, track({ id: `source-${String(position)}`, kind: 'audio', name }));
    return result;
};

/** The furthest right any column name reaches, at six pixels a character and its own slant. */
const getFurthestName = (result: ReturnType<typeof layout>): number => {
    const slant = Math.cos((result.turnDegrees * Math.PI) / 180);
    const reaches = Array.from(
        result.names,
        ([id, name]) => (result.lineX.get(id) ?? Number.NaN) + name.length * 6 * slant + 8
    );
    return Math.floor(Math.max(...reaches));
};

describe('layoutRouting', () => {
    it.each([
        ['the last of 12 columns beside a bus', [...renamed(sources(12), 11, SIXTEEN_CHARACTERS), ...buses(1)]],
        ['the last of 30 columns and no bus', renamed(sources(30), 29, LONG_NAME)],
        ['the column before the last', renamed(sources(30), 28, LONG_NAME)],
        ['a column a few before the last', renamed(sources(30), 27, LONG_NAME)],
    ])('closes up the columns until the name over %s fits the panel', (_, tracks) => {
        const result = layout(tracks);

        expect(result.width).toBe(930);
        expect(getFurthestName(result)).toBeLessThanOrEqual(930);
        expect(result.step).toBeGreaterThan(20.5);
    });

    it('keeps the gap between folders while it closes the columns up', () => {
        const grouped = sources(30).map((source, position) => {
            if (position >= 15) {
                return source;
            }
            return { ...source, parentId: 'group' };
        });

        const result = layout([track({ id: 'group', kind: 'folder' }), ...renamed(grouped, 29, LONG_NAME)]);

        const x = (id: string): number => result.lineX.get(id) ?? Number.NaN;
        expect(x('source-15') - x('source-14')).toBeCloseTo(result.step + 8);
        expect(result.width).toBe(930);
        expect(getFurthestName(result)).toBeLessThanOrEqual(930);
    });

    it('leaves the columns sharing the width when every name already fits', () => {
        const result = layout([...sources(12), ...buses(1)]);

        expect(result.step).toBeCloseTo((930 - 112 - 14 - 12 - 17 - 6) / 11.5);
    });

    it('scrolls at the least distance when a name still sticks out there', () => {
        const result = layout(renamed(sources(37), 36, LONG_NAME));

        expect(result.step).toBe(20.5);
        expect(result.width).toBeGreaterThan(930);
    });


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

    it('never splits an emoji when it cuts a name', () => {
        const result = layout([track({ id: 'long', kind: 'audio', name: 'abcdefghijklmnopqrstuvw🎹xyz' })]);

        expect(result.names.get('long')).toBe('abcdefghijklmnopqrstuvw…');
    });

    it('never splits a joined emoji when it cuts a name', () => {
        const family = '👨\u200D👩\u200D👧';
        const result = layout([track({ id: 'long', kind: 'audio', name: `abcdefghijklmnopqrst${family}xyz` })]);

        expect(result.names.get('long')).toBe('abcdefghijklmnopqrst…');
    });

    it('cuts a name shorter where the columns stand close and the names turn steeply', () => {
        const long = track({ id: 'long', kind: 'audio', name: 'abcdefghijklmnopqrstuvwxyz' });

        const result = layout([long, ...sources(59)]);

        expect(result.names.get('long')).toBe('abcdefghijklmnopqr…');
    });

    it.each([3, 30])('keeps the names of %i columns 12.9 apart across the slant', (count) => {
        const result = layout(sources(count));

        expect(result.step * Math.sin((result.turnDegrees * Math.PI) / 180)).toBeCloseTo(12.9);
    });

    it('shares the height between the rails', () => {
        const result = layout([...sources(1), ...buses(3)]);

        expect(result.rail).toBe(69);
        expect(result.height).toBe(250);
    });

    it('stands every bus line right of every column', () => {
        const result = layout([...sources(60), ...buses(3)]);
        const columnXs = sources(60).map((source) => result.lineX.get(source.id) ?? Number.NaN);
        const busXs = buses(3).map((bus) => result.lineX.get(bus.id) ?? Number.NaN);

        expect(Math.min(...busXs)).toBeGreaterThan(Math.max(...columnXs));
    });

    it('meets rails, folder rows and Master without overlap', () => {
        const result = layout([
            track({ id: 'first-folder', kind: 'folder' }),
            track({ id: 'second-folder', kind: 'folder' }),
            track({ id: 'first', kind: 'audio', outputId: 'first-folder' }),
            track({ id: 'second', kind: 'audio', outputId: 'second-folder' }),
            ...buses(2),
        ]);
        const rowTop = (id: string): number => getFolderRowTop(result.folderY.get(id) ?? Number.NaN);

        expect(result.top + 2 * result.rail).toBe(rowTop('first-folder'));
        expect(rowTop('first-folder') + 17).toBe(rowTop('second-folder'));
        expect(rowTop('second-folder') + 17).toBe(result.height - 21);
    });
});

describe('layoutInPanel', () => {
    it('lays a tall drawing whose names can fit out beside the scrollbar', () => {
        const result = layoutInPanel({
            model: buildRoutingModel([...renamed(sources(12), 11, SIXTEEN_CHARACTERS), ...buses(1)]),
            width: 930,
            innerWidth: 919,
            height: 50,
            measure: (text) => text.length * 6,
        });

        expect(result.panelWidth).toBe(919);
        expect(result.layout.width).toBe(919);
    });
});

describe('canPinNames', () => {
    it('keeps the names put only while a rail and Master still fit below them', () => {
        const result = layout([...sources(1), ...buses(3)]);
        const needed = result.top - 2 + result.rail + 21;

        expect(canPinNames(result, needed, 3)).toBe(true);
        expect(canPinNames(result, needed - 1, 3)).toBe(false);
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
