import { describe, expect, it } from 'vitest';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { createMarker, type Marker } from '../../../models/Marker';
import { getRulerFlags, type NumberedBar, type RulerTextKind } from '../rulerFlagLayout';

/** Six px a letter of a name and seven a digit. */
const measureText = (text: string, kind: RulerTextKind): number => text.length * (kind === 'name' ? 6 : 7);

const marker = (name: string, beat: number, color: string = MARKER_COLOR_PRESETS[0]): Marker => ({
    id: name,
    name,
    beat,
    color,
});

/** Every bar of a 4/4 project, numbered. */
const bars: NumberedBar[] = Array.from({ length: 8 }, (_, index) => ({ bar: index + 1, startBeat: index * 4 }));

type Layout = Partial<Parameters<typeof getRulerFlags>[0]> & { markers: Marker[] };

const layOut = (input: Layout) =>
    getRulerFlags({
        sections: [],
        numberedBars: bars,
        pixelsPerBeat: 20,
        scrollX: 0,
        viewWidth: 640,
        activeId: null,
        measureText,
        ...input,
    });

const flagsOf = (input: Layout) => layOut(input).flags;

describe('getRulerFlags', () => {
    it('puts the number right of the cloth and the name after the number on a numbered bar', () => {
        // Beat 8 at 20px: pole 160, cloth to 168, bar 3 at 171, a 7px number and 4px before the name.
        const { flags, barNumbers } = layOut({ markers: [marker('Verse', 8)] });

        expect(flags).toMatchObject([{ poleX: 160, nameSpan: { x: 182, width: 30 } }]);
        expect(barNumbers[2]).toMatchObject({ bar: 3, x: 171 });
    });

    it('stands the name right after the cloth on a bar without a number', () => {
        const { flags, barNumbers } = layOut({ markers: [marker('Verse', 9)] });

        expect(flags).toMatchObject([{ poleX: 180, nameSpan: { x: 191, width: 30 } }]);
        expect(barNumbers.map(({ x }) => x)).toEqual(bars.map(({ startBeat }) => startBeat * 20 + 5));
    });

    it.each([
        // Verse ends at 61px: a pole at 64px leaves it 3px, one at 66px leaves it 5px.
        { spot: 'a next pole 3px on', markers: [marker('Verse', 1), marker('Chorus', 3.2)], isNamed: false },
        { spot: 'a next pole 5px on', markers: [marker('Verse', 1), marker('Chorus', 3.3)], isNamed: true },
        // Bar 2 starts at 80px. The names end at 76px and 77px.
        { spot: 'a bar line 4px on', markers: [marker('Aaaa', 2.05)], isNamed: true },
        { spot: 'a bar line 3px on', markers: [marker('Aaaa', 2.1)], isNamed: false },
    ])('shows the name whole or not at all beside $spot', ({ markers, isNamed }) => {
        const [first] = flagsOf({ markers });

        expect(first?.nameSpan !== null).toBe(isNamed);
    });

    it('keeps the flag that takes Tab left of the view, without a name', () => {
        // Off a bar line, so that no number moves the name to where it would fit.
        const [first] = flagsOf({ markers: [marker('Verse', 1)], scrollX: 40, activeId: 'Verse' });

        expect(first).toMatchObject({ id: 'Verse', poleX: -20, nameSpan: null });
    });

    it('drops a name the view edge would cut', () => {
        expect(flagsOf({ markers: [marker('Verse', 9)], viewWidth: 220 })[0]?.nameSpan).toBeNull();
        expect(flagsOf({ markers: [marker('Verse', 9)], viewWidth: 221 })[0]?.nameSpan).not.toBeNull();
    });

    it('stands the later of two flags on one beat a cloth to the right, and names it alone', () => {
        const { flags, barNumbers } = layOut({ markers: [marker('One', 8), marker('Two', 8)] });

        expect(flags).toMatchObject([
            { id: 'One', poleX: 160, nameSpan: null },
            { id: 'Two', poleX: 167, nameSpan: { x: 189, width: 18 } },
        ]);
        expect(barNumbers[2]?.x).toBe(178);
    });

    it('names only the last of the flags that share a pole, one of them stacked there', () => {
        // At 7px a beat the two on beat 9 stand at 63 and 70, and beat 10 stands at 70 too.
        const flags = flagsOf({
            markers: [marker('A', 9), marker('B', 9), marker('C', 10)],
            numberedBars: [],
            pixelsPerBeat: 7,
        });

        expect(flags.map((flag) => [flag.id, flag.poleX, flag.nameSpan !== null])).toEqual([
            ['A', 63, false],
            ['B', 70, false],
            ['C', 70, true],
        ]);
    });

    it('ends a name’s room at the nearest pole to its right, though an earlier beat stacked it there', () => {
        // At 4px a beat the three on beat 8 stand at 32, 39 and 46, and beat 9 stands between them at 36.
        const flags = flagsOf({
            markers: [marker('One', 8), marker('Two', 8), marker('Three', 8), marker('Next', 9)],
            numberedBars: [],
            pixelsPerBeat: 4,
        });

        expect(flags.map((flag) => [flag.id, flag.nameSpan !== null])).toEqual([
            ['One', false],
            ['Two', false],
            ['Three', true],
            ['Next', false],
        ]);
    });

    it('lays flags out in beat order, whatever the array order', () => {
        const flags = flagsOf({ markers: [marker('Outro', 24), marker('Intro', 0), marker('Verse', 8)] });

        expect(flags.map((flag) => flag.id)).toEqual(['Intro', 'Verse', 'Outro']);
    });

    it('follows the scroll and leaves out what is scrolled past, keeping the flag that holds the keyboard', () => {
        const markers = [marker('Intro', 0), marker('Verse', 10), marker('Outro', 100)];

        const scrolled = flagsOf({ markers, scrollX: 100 });
        const kept = flagsOf({ markers, scrollX: 100, activeId: 'Intro' });

        expect(scrolled.map((flag) => [flag.id, flag.poleX])).toEqual([['Verse', 100]]);
        expect(kept.map((flag) => [flag.id, flag.poleX])).toEqual([
            ['Intro', -100],
            ['Verse', 100],
        ]);
    });

    it('gives Tab to the first flag in view until another one holds the keyboard', () => {
        const markers = [marker('Intro', 0), marker('Verse', 10), marker('Outro', 20)];

        expect(layOut({ markers, scrollX: 100 }).tabStopId).toBe('Verse');
        expect(layOut({ markers, scrollX: 100, activeId: 'Outro' }).tabStopId).toBe('Outro');
        expect(layOut({ markers, scrollX: 10_000 }).tabStopId).toBe('Intro');
        expect(layOut({ markers: [] }).tabStopId).toBeNull();
    });

    it('leaves out a name the section band already shows at the same beat', () => {
        const section = { id: 's', name: 'Verse', startBeat: 9, endBeat: 20, color: MARKER_COLOR_PRESETS[0] };

        expect(flagsOf({ markers: [marker('Verse', 9)], sections: [section] })[0]?.nameSpan).toBeNull();
        expect(flagsOf({ markers: [marker('Chorus', 9)], sections: [section] })[0]?.nameSpan).not.toBeNull();
    });

    it('stays neutral for the colours a marker gets unasked, and tints a chosen one', () => {
        const flags = flagsOf({
            markers: [
                createMarker(0, 'New'),
                marker('Template', 8, MARKER_COLOR_PRESETS[4]),
                marker('Chosen', 16, MARKER_COLOR_PRESETS[5]),
            ],
        });

        expect(flags.map((flag) => flag.tint)).toEqual([null, null, MARKER_COLOR_PRESETS[5]]);
    });
});

describe('bar numbers beside flags that do not stand on their bar', () => {
    // At 12px a beat every other bar is numbered: bar 11 starts at 480px, bar 13 at 576px.
    const numbered = Array.from({ length: 7 }, (_, index) => ({ bar: index * 2 + 1, startBeat: index * 8 }));
    const numberOf = (beats: number[]) =>
        layOut({
            markers: beats.map((beat) => marker(`m${beat}`, beat)),
            numberedBars: numbered,
            pixelsPerBeat: 12,
        }).barNumbers.find((number) => number.bar === 11)?.x;

    it.each([
        { spot: 'no flag', beats: [], x: 485 },
        { spot: 'a cloth ending short of it', beats: [39.5], x: 485 },
        { spot: 'a flag on the second beat of its bar', beats: [41], x: 503 },
        { spot: 'two flags one beat apart', beats: [40, 41], x: 503 },
        { spot: 'flags that leave it just room', beats: [40, 41, 42, 43, 44, 45], x: 551 },
        { spot: 'flags that leave it none', beats: [40, 41, 42, 43, 44, 45, 46], x: null },
    ])('keeps a number clear beside $spot', ({ beats, x }) => {
        expect(numberOf(beats)).toBe(x);
    });

    it('stands a name after the number its flag pushed on', () => {
        const [flag] = layOut({
            markers: [marker('Aaaa', 41)],
            numberedBars: numbered,
            pixelsPerBeat: 12,
        }).flags;

        expect(flag?.nameSpan?.x).toBe(503 + 14 + 4);
    });
});
