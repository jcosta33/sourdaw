import { describe, expect, it } from 'vitest';

import { type Track } from '../../../../models/TrackViewTypes';
import { layoutRouting } from '../routingLayout';
import { buildRoutingModel } from '../routingModel';
import { getBusPath, getFolderPath } from '../routingPaths';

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

const draw = (tracks: Track[]) => {
    const model = buildRoutingModel(tracks);
    const layout = layoutRouting({ model, width: 930, height: 250, measure: (text) => text.length * 6 });
    const paths = new Map(model.folderRows.map((row) => [row.track.id, getFolderPath(row, model, layout)]));
    const busPaths = new Map(model.buses.map((bus) => [bus.track.id, getBusPath(bus, model, layout).d]));

    return {
        layout,
        busPath: (id: string): string => busPaths.get(id) ?? '',
        railMiddle: (id: string): number => (layout.railY.get(id) ?? Number.NaN) + 0.5,
        x: (id: string): number => layout.lineX.get(id) ?? Number.NaN,
        riser: (id: string): number => paths.get(id)?.dot.x ?? Number.NaN,
        path: (id: string): string => paths.get(id)?.d ?? '',
    };
};

/** Every x a path visits, from its move, horizontal and curve commands. */
const pathXs = (d: string): number[] => {
    const xs: number[] = [];
    for (const [, command, values = ''] of d.matchAll(/([MHQ])([^MHQV]+)/g)) {
        const numbers = values.trim().split(' ').map(Number);
        const step = command === 'H' ? 1 : 2;
        for (let position = 0; position < numbers.length; position += step) {
            xs.push(numbers[position] ?? Number.NaN);
        }
    }
    return xs;
};

const outer = track({ id: 'outer', kind: 'folder' });
const inner = track({ id: 'inner', kind: 'folder', outputId: 'outer' });

describe('getFolderPath', () => {
    it('turns short of the bus lines and reaches out to a bus that outputs to the folder', () => {
        const drawing = draw([
            track({ id: 'group', kind: 'folder' }),
            track({ id: 'bus', kind: 'bus', outputId: 'group' }),
        ]);

        expect(drawing.riser('group')).toBeCloseTo(drawing.layout.end - 3);
        expect(drawing.riser('group')).toBeLessThan(drawing.x('bus'));
        expect(Math.max(...pathXs(drawing.path('group')))).toBe(drawing.x('bus'));
        expect(Math.max(...pathXs(drawing.path('group')))).toBeLessThanOrEqual(drawing.layout.width);
    });

    it.each([
        ['first', [inner, outer]],
        ['second', [outer, inner]],
    ])('turns an outer folder right of an inner folder listed %s and starts its line there', (_, folders) => {
        const drawing = draw([...folders, track({ id: 'lead', kind: 'audio', outputId: 'inner' })]);

        expect(drawing.riser('inner')).toBeCloseTo(drawing.x('lead') + drawing.layout.step / 2 + 3);
        expect(drawing.riser('outer')).toBeGreaterThanOrEqual(drawing.riser('inner') + 3);
        expect(Math.min(...pathXs(drawing.path('outer')))).toBe(drawing.riser('inner'));
    });

    it('gives sibling folders that only buses reach a lane each, 5 apart', () => {
        const drawing = draw([
            track({ id: 'first', kind: 'folder' }),
            track({ id: 'second', kind: 'folder' }),
            track({ id: 'bus-a', kind: 'bus', outputId: 'first' }),
            track({ id: 'bus-b', kind: 'bus', outputId: 'second' }),
        ]);

        expect(drawing.riser('second') - drawing.riser('first')).toBeCloseTo(5);
    });

    it('turns an outer folder whose column is left of the inner column a lane right of the inner riser', () => {
        const drawing = draw([
            outer,
            inner,
            track({ id: 'left', kind: 'audio', outputId: 'outer' }),
            track({ id: 'right', kind: 'audio', outputId: 'inner' }),
        ]);

        expect(drawing.x('left')).toBeLessThan(drawing.x('right'));
        expect(drawing.riser('outer')).toBeGreaterThanOrEqual(drawing.riser('inner') + 5);
    });

    it('reaches from a folder’s columns out to a bus that also outputs to it', () => {
        const drawing = draw([
            track({ id: 'group', kind: 'folder' }),
            track({ id: 'lead', kind: 'audio', outputId: 'group' }),
            track({ id: 'bus', kind: 'bus', outputId: 'group' }),
        ]);

        expect(Math.min(...pathXs(drawing.path('group')))).toBe(drawing.x('lead'));
        expect(Math.max(...pathXs(drawing.path('group')))).toBe(drawing.x('bus'));
    });

    it('keeps many folders that only buses reach apart and short of the first bus line', () => {
        const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
        const folders = ids.map((id) => track({ id, kind: 'folder' }));
        const busTracks = ids.map((id) => track({ id: `bus-${id}`, kind: 'bus', outputId: id }));
        const drawing = draw([...folders, ...busTracks]);
        const risers = ids.map((id) => drawing.riser(id));
        const firstBusLine = Math.min(...busTracks.map((bus) => drawing.x(bus.id)));

        expect(new Set(risers).size).toBe(ids.length);
        expect(Math.max(...risers)).toBeLessThanOrEqual(firstBusLine - 3 + 0.001);
    });

    it('stands every riser right of the columns when two folders output to each other', () => {
        const drawing = draw([
            track({ id: 'first', kind: 'folder', outputId: 'second' }),
            track({ id: 'second', kind: 'folder', outputId: 'first' }),
            track({ id: 'lead', kind: 'audio', outputId: 'first' }),
        ]);

        expect(drawing.riser('first')).toBeGreaterThan(drawing.x('lead'));
        expect(drawing.riser('second')).toBeGreaterThan(drawing.x('lead'));
        expect(drawing.riser('first')).not.toBe(drawing.riser('second'));
    });

    it('runs from its riser to the rail of the bus the folder outputs to', () => {
        const drawing = draw([
            track({ id: 'group', kind: 'folder', outputId: 'bus' }),
            track({ id: 'lead', kind: 'audio', outputId: 'group' }),
            track({ id: 'bus', kind: 'bus' }),
        ]);
        const railY = (drawing.layout.railY.get('bus') ?? Number.NaN) + 0.5;

        expect(drawing.path('group').endsWith(`V${railY}`)).toBe(true);
        expect(Math.min(...pathXs(drawing.path('group')))).toBe(drawing.x('lead'));
    });

    it('closes up the lanes so that no folder path runs past the drawing', () => {
        const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
        const folders = ids.map((id, depth) => track({ id, kind: 'folder', outputId: ids[depth + 1] ?? 'master' }));
        const drawing = draw([...folders, track({ id: 'lead', kind: 'audio', outputId: 'a' })]);
        const risers = ids.map((id) => drawing.riser(id));

        expect(risers).toEqual(risers.toSorted((first, second) => first - second));
        expect(new Set(risers).size).toBe(ids.length);
        const furthest = Math.max(...ids.flatMap((id) => pathXs(drawing.path(id))));
        expect(furthest).toBeLessThanOrEqual(drawing.layout.width);
    });
});

describe('getBusPath', () => {
    const toBus = [{ busId: 'fed', level: 0.5, preFader: false }];

    it('starts where the bus lines begin and turns down to Master when nothing feeds the bus', () => {
        const drawing = draw([track({ id: 'bus', kind: 'bus' })]);
        const x = drawing.x('bus');
        const rail = drawing.railMiddle('bus');

        expect(drawing.busPath('bus')).toBe(
            `M${drawing.layout.end} ${rail}H${x - 5}Q${x} ${rail} ${x} ${rail + 5}V${drawing.layout.masterY}`
        );
    });

    it('starts at the nearest column that feeds it', () => {
        const drawing = draw([
            track({ id: 'first', kind: 'audio', sends: toBus }),
            track({ id: 'second', kind: 'audio', outputId: 'fed' }),
            track({ id: 'fed', kind: 'bus' }),
        ]);

        expect(drawing.busPath('fed').startsWith(`M${drawing.x('second')} `)).toBe(true);
    });

    it('starts at the feeding column when a bus on the left also feeds it', () => {
        const drawing = draw([
            track({ id: 'lead', kind: 'audio', outputId: 'fed' }),
            track({ id: 'fed', kind: 'bus' }),
            track({ id: 'feeder', kind: 'bus', outputId: 'fed' }),
        ]);

        expect(drawing.x('feeder')).toBeLessThan(drawing.x('fed'));
        expect(drawing.busPath('fed').startsWith(`M${drawing.x('lead')} `)).toBe(true);
    });

    it('starts at the furthest of the buses on the left that feed it', () => {
        const drawing = draw([
            track({ id: 'fed', kind: 'bus' }),
            track({ id: 'a', kind: 'bus', outputId: 'fed' }),
            track({ id: 'b', kind: 'bus', outputId: 'fed' }),
        ]);

        expect(drawing.x('b')).toBeLessThan(drawing.x('a'));
        expect(drawing.busPath('fed').startsWith(`M${drawing.x('b')} `)).toBe(true);
    });

    it('turns up to the rail of a bus above that it outputs to', () => {
        const upper = track({ id: 'upper', kind: 'bus' });
        const drawing = draw([upper, track({ id: 'lower', kind: 'bus', outputId: 'upper' })]);
        const x = drawing.x('lower');
        const rail = drawing.railMiddle('lower');

        const turn = `Q${x} ${rail} ${x} ${rail - 5}V${drawing.railMiddle('upper')}`;
        expect(drawing.busPath('lower').endsWith(turn)).toBe(true);
    });

    it('adds a stretch from its rail to a rail it sends to', () => {
        const drawing = draw([track({ id: 'fed', kind: 'bus' }), track({ id: 'sender', kind: 'bus', sends: toBus })]);
        const x = drawing.x('sender');

        const stretch = `M${x} ${drawing.railMiddle('fed')}V${drawing.railMiddle('sender')}`;
        expect(drawing.busPath('sender').endsWith(stretch)).toBe(true);
    });

    type Drawing = ReturnType<typeof draw>;
    const whereBusLinesBegin = (drawing: Drawing): number => drawing.layout.end;
    const atTheFeeder = (drawing: Drawing): number => drawing.x('feeder');

    it.each([
        ['listed first, so to its right, by output', true, { outputId: 'fed' }, whereBusLinesBegin],
        ['listed second, so to its left, by output', false, { outputId: 'fed' }, atTheFeeder],
        ['listed first, so to its right, by send', true, { sends: toBus }, whereBusLinesBegin],
        ['listed second, so to its left, by send', false, { sends: toBus }, atTheFeeder],
    ])('runs its rail out to a bus %s', (_, isFeederFirst, feed, getStart) => {
        const fed = track({ id: 'fed', kind: 'bus' });
        const feeder = track({ id: 'feeder', kind: 'bus', ...feed });
        const inOrder = [fed, feeder];
        if (isFeederFirst) {
            inOrder.reverse();
        }

        const drawing = draw(inOrder);
        const path = drawing.busPath('fed');

        expect(path.startsWith(`M${getStart(drawing)} `)).toBe(true);
        expect(Math.max(...pathXs(path))).toBe(Math.max(drawing.x('fed'), drawing.x('feeder')));
    });

    const whereTheGroupTurns = (drawing: Drawing): number => drawing.riser('group');

    it.each([
        ['starts where a folder row that outputs to it turns', 'fed', whereTheGroupTurns],
        ['ignores a folder row that outputs to Master', 'master', whereBusLinesBegin],
    ])('%s', (_, outputId, getStart) => {
        const drawing = draw([
            track({ id: 'group', kind: 'folder', outputId }),
            track({ id: 'lead', kind: 'audio', outputId: 'group' }),
            track({ id: 'fed', kind: 'bus' }),
        ]);

        expect(drawing.riser('group')).toBeLessThan(drawing.layout.end);
        expect(drawing.busPath('fed').startsWith(`M${getStart(drawing)} `)).toBe(true);
    });
});
