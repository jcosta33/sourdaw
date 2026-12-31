import { describe, expect, it } from 'vitest';

import { templates } from '../../../../useCases/projectTemplates/templateDefinitions/helpers';
import { drawBeatLines, drawTemplatePicture } from '../drawTemplatePicture';
import { PICTURE_BEATS, type TemplatePictureLane } from '../templatePictureLanes';
import { getTemplatePicture, TEMPLATE_PICTURES } from '../templatePictures';

const SIZE = { width: 200, height: 152 };
const PICTURES = Object.entries(TEMPLATE_PICTURES);
const PICTURED_IDS = templates.map((template) => template.id).filter((id) => id !== 'empty');

type LaneValues = {
    beats: number[];
    /** Opacities and levels. */
    shares: number[];
    /** Sizes, widths, lengths and steps. */
    extents: number[];
    pitches: number[];
};

function valuesOf(lane: TemplatePictureLane): LaneValues {
    const values: LaneValues = { beats: [], shares: [], extents: [lane.size], pitches: [] };
    switch (lane.kind) {
        case 'hit':
            return { ...values, beats: [...lane.at], shares: [lane.opacity], extents: [lane.size, lane.width] };
        case 'notes':
            return {
                beats: lane.notes.flatMap(([start, length]) => [start, start + length]),
                shares: [lane.opacity],
                extents: [lane.size, lane.thickness, ...lane.notes.map(([, length]) => length)],
                pitches: lane.notes.map(([, , pitch]) => pitch),
            };
        case 'voice':
            return {
                ...values,
                beats: lane.phrases.flatMap(([start, end]) => [start, end]),
                shares: [lane.opacity, ...lane.phrases.map(([, , level]) => level)],
                extents: [lane.size, ...lane.phrases.map(([start, end]) => end - start)],
            };
        case 'swell':
            return {
                ...values,
                beats: lane.points.map(([beat]) => beat),
                shares: [lane.opacity, ...lane.points.map(([, level]) => level)],
                extents: [lane.size, lane.lines],
            };
        case 'grain':
            return { ...values, shares: [lane.opacity], extents: [lane.size, lane.step, lane.least, lane.spread] };
        case 'pump':
        case 'scatter':
            return values;
    }
    const unhandled: never = lane;
    throw new Error(`unhandled lane: ${JSON.stringify(unhandled)}`);
}

describe('template pictures', () => {
    it.each(PICTURED_IDS)('has a picture for %s', (id) => {
        expect(getTemplatePicture(id)?.lanes.length).toBeGreaterThan(0);
    });

    it('pictures only templates that exist', () => {
        expect(Object.keys(TEMPLATE_PICTURES).toSorted()).toEqual(PICTURED_IDS.toSorted());
    });

    it.each(['empty', 'definitely-not-a-template', 'toString'])('has no picture for %s', (id) => {
        expect(getTemplatePicture(id)).toBeNull();
    });

    it.each(PICTURES)('gives %s a six-digit colour and a short text', (_id, picture) => {
        expect(picture.colour).toMatch(/^#[\da-f]{6}$/u);
        expect(picture.summary.length).toBeGreaterThan(0);
    });

    it.each(PICTURES)('keeps every value of %s in range', (_id, picture) => {
        const values = picture.lanes.map(valuesOf);
        const beats = values.flatMap((value) => value.beats);
        const shares = values.flatMap((value) => value.shares);
        const extents = values.flatMap((value) => value.extents);
        const pitches = values.flatMap((value) => value.pitches);

        expect(beats.filter((beat) => beat < 0 || beat > PICTURE_BEATS)).toEqual([]);
        expect(shares.filter((share) => share < 0 || share > 1)).toEqual([]);
        expect(extents.filter((extent) => !(extent > 0))).toEqual([]);
        expect(pitches.filter((pitch) => pitch < 0 || pitch > 127)).toEqual([]);
    });

    it.each(PICTURES)('draws %s the same way every time, one mark or more for each lane', (_id, picture) => {
        const drawn = drawTemplatePicture(picture.lanes, SIZE);

        expect(drawTemplatePicture(picture.lanes, SIZE)).toEqual(drawn);
        expect(drawn.length).toBeGreaterThanOrEqual(picture.lanes.length);
        expect(drawn.filter((mark) => mark.d === '' || mark.d.includes('NaN'))).toEqual([]);
        expect(new Set(drawn.map((mark) => mark.id)).size).toBe(drawn.length);
    });

    it('rules lines at beats 2, 4 and 6 and none at the first beat', () => {
        expect(drawBeatLines(SIZE)).toBe('M56 0V152M100 0V152M144 0V152');
    });

    it('states the Pop Song tempo in its short text', () => {
        expect(getTemplatePicture('pop-song')?.summary).toContain('100 BPM');
    });

    it.each([
        ['demo-nebula-drift', 8],
        ['demo-concrete-pulse', 11],
        ['demo-glass-canopy', 10],
        ['demo-amber-crumb', 9],
    ])('draws %s with %i lanes', (id, count) => {
        expect(getTemplatePicture(id)?.lanes).toHaveLength(count);
    });

    it('draws Concrete Pulse at the demo tempo with its four-on-the-floor kick and its repeating pulse figure', () => {
        const picture = getTemplatePicture('demo-concrete-pulse');
        const lanes = picture?.lanes ?? [];
        const figure = [60, 67, 63, 70, 60, 72, 67, 63];

        expect(picture?.summary).toContain('132 BPM');
        expect(lanes.find((lane) => lane.track === 'Kick')).toMatchObject({
            kind: 'hit',
            at: [0, 1, 2, 3, 4, 5, 6, 7],
        });
        expect(lanes.find((lane) => lane.track === 'Hypnotic Sequence')).toMatchObject({
            kind: 'notes',
            notes: Array.from({ length: 32 }, (_, step) => [step / 4, 0.2, figure[step % figure.length]]),
        });
    });
});
