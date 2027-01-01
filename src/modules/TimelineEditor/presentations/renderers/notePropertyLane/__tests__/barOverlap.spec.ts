import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resolveToken } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { type MidiNote, laneYForValue } from '../../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';
import { drawNotePropertyLane, hitNoteAtX } from '../notePropertyLaneRenderer';

vi.mock('#/utils/UI/resolveToken', () => ({ resolveToken: vi.fn() }));

const CLIP_COLORS = [...CLIP_COLOR_PRESETS, ...TRACK_COLOR_PRESETS, '#ffffff', '#000000', '#ffff00', '#00ffff'];
const LANE_HEIGHT = 111;
const DIGIT_WIDTH = 6;
/** Three beats at 40px a beat, painted from half a pixel in. */
const BAR_WIDTH = 119;
/** Inside both bars of a chord, clear of the grid's lines. */
const SAMPLE_X = 30;

type Fill = { color: string; x: number; y: number; width: number; height: number };
/** A digit, its ink and what had been filled when it was drawn. */
type Glyph = { text: string; color: string; x: number; y: number; fillsBefore: number };
type Picture = { fills: Fill[]; glyphs: Glyph[] };

const context = (): CanvasRenderingContext2D => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    return ctx;
};

const hexOf = (style: CanvasRenderingContext2D['fillStyle']): string => {
    const channels = typeof style === 'string' ? parseCssColor(style) : null;
    if (!channels) {
        throw new TypeError('expected a readable fill colour');
    }
    const pairs = channels.slice(0, 3).map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${pairs.join('')}`;
};

const chordNote = (id: string, velocity: number): MidiNote => ({
    id,
    pitch: 60,
    startBeat: 0,
    duration: 3,
    velocity,
});

type PaintInput = { notes: MidiNote[]; selected?: string[]; color?: string; height?: number };

const paint = ({ notes, selected = [], color = '#ffffff', height = LANE_HEIGHT }: PaintInput): Picture => {
    const ctx = context();
    const picture: Picture = { fills: [], glyphs: [] };
    const fillRect = vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
        picture.fills.push({ color: hexOf(ctx.fillStyle), x, y, width, height });
    });
    const fillText = vi.spyOn(ctx, 'fillText').mockImplementation((text, x, y) => {
        picture.glyphs.push({ text, color: hexOf(ctx.fillStyle), x, y, fillsBefore: picture.fills.length });
    });
    const container = document.createElement('div');
    container.getBoundingClientRect = () => new DOMRect(0, 0, 200, height);
    const scrollElement = document.createElement('div');
    Object.defineProperty(scrollElement, 'clientWidth', { value: 200 });

    drawNotePropertyLane({
        canvas: document.createElement('canvas'),
        container,
        scrollElement,
        laneNotes: notes.map((note) => ({ note, clipId: 'clip' })),
        selectedNoteIds: new Set(selected),
        beatWidth: 40,
        label: 'Velocity',
        getValue: (note) => note.velocity,
        colorForClip: () => color,
    });
    fillRect.mockRestore();
    fillText.mockRestore();
    return picture;
};

/** The colour on top at a point among the fills given. */
const colorAt = (fills: readonly Fill[], x: number, y: number): string | undefined =>
    fills.findLast((fill) => x >= fill.x && x < fill.x + fill.width && y >= fill.y && y < fill.y + fill.height)?.color;

const edgeOf = (picture: Picture, velocity: number): Fill => {
    const top = laneYForValue(velocity, LANE_HEIGHT);
    const edge = picture.fills.find((fill) => fill.height === 2 && fill.width === BAR_WIDTH && fill.y === top);
    if (!edge) {
        throw new TypeError(`expected an edge for velocity ${velocity}`);
    }
    return edge;
};

const written = (picture: Picture): string => picture.glyphs.map((glyph) => glyph.text).join('');

describe.each(THEMES)('%s note property lane with overlapping bars', (theme) => {
    const measureText = Object.getOwnPropertyDescriptor(context(), 'measureText') ?? {};
    const lane = readThemeToken(theme, '--color-piano-roll-lane');

    beforeEach(() => {
        vi.mocked(resolveToken).mockImplementation((property, fallback) => {
            if (property.startsWith('--color-') || property.startsWith('--piano-roll-')) {
                return readThemeToken(theme, property);
            }
            return fallback;
        });
        Object.defineProperty(context(), 'measureText', { configurable: true, value: () => ({ width: DIGIT_WIDTH }) });
    });

    afterEach(() => {
        Object.defineProperty(context(), 'measureText', measureText);
        vi.mocked(resolveToken).mockReset();
    });

    it.each<[string[]]>([[[]], [['high']], [['low']], [['high', 'low']]])(
        'keeps the lower edge and every number readable with %j selected',
        (selected) => {
            for (const color of CLIP_COLORS) {
                const picture = paint({
                    notes: [chordNote('high', 100), chordNote('low', 60)],
                    selected,
                    color,
                });
                const edge = edgeOf(picture, 60);

                for (const beside of [edge.y - 0.5, edge.y + 2.5]) {
                    expect(colorAt(picture.fills, SAMPLE_X, beside), color).toBe(lane);
                }
                expect(contrastRatio(edge.color, lane), color).toBeGreaterThanOrEqual(3);
                expect(written(picture)).toHaveLength('10060'.length);
                for (const glyph of picture.glyphs) {
                    const behind = colorAt(picture.fills.slice(0, glyph.fillsBefore), glyph.x + 3, glyph.y - 4);
                    expect(behind, color).toBe(lane);
                    expect(contrastRatio(glyph.color, lane), color).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    );

    it('sets no gap under the upper edge, which has no other body behind it', () => {
        const picture = paint({ notes: [chordNote('high', 100), chordNote('low', 60)] });
        const edge = edgeOf(picture, 100);

        expect(colorAt(picture.fills, SAMPLE_X, edge.y + 2.5)).not.toBe(lane);
    });

    it('shows one number for equal values in a chord', () => {
        const picture = paint({ notes: [chordNote('first', 100), chordNote('second', 100)] });

        expect(written(picture)).toBe('100');
    });

    it.each<[string[]]>([[[]], [['high']], [['low']]])(
        'gives close values the higher number alone, with %j selected',
        (selected) => {
            const picture = paint({ notes: [chordNote('high', 100), chordNote('low', 96)], selected });

            expect(written(picture)).toBe('100');
            for (const velocity of [100, 96]) {
                const edge = edgeOf(picture, velocity);
                expect(colorAt(picture.fills, SAMPLE_X, edge.y + 0.5)).toBe(edge.color);
            }
        }
    );

    it.each([
        { velocities: [100, 96, 92, 88], height: 86 },
        { velocities: [100, 99], height: LANE_HEIGHT },
    ])('writes only the highest value of $velocities, above its own edge', ({ velocities, height }) => {
        const notes = velocities.map((velocity) => chordNote(`at-${velocity}`, velocity));

        const picture = paint({ notes, height });

        const baseline = laneYForValue(100, height) - 4;
        expect(written(picture)).toBe('100');
        expect(picture.glyphs.map((glyph) => glyph.y)).toEqual([baseline, baseline, baseline]);
    });

    it.each([
        { selectedVelocity: 100, otherVelocity: 100 },
        { selectedVelocity: 99, otherVelocity: 100 },
    ])(
        'paints a selected bar of velocity $selectedVelocity over a later one of $otherVelocity',
        ({ selectedVelocity, otherVelocity }) => {
            // Under 24px a bar has no number, so its colours alone show the selection.
            const first = { ...chordNote('first', selectedVelocity), duration: 0.5 };
            const second = { ...chordNote('second', otherVelocity), duration: 0.5 };
            const alone = paint({ notes: [first], selected: ['first'] });

            const picture = paint({ notes: [first, second], selected: ['first'] });

            const top = laneYForValue(selectedVelocity, LANE_HEIGHT);
            for (const y of [top + 0.5, top + 10]) {
                expect(colorAt(picture.fills, 10, y)).toBe(colorAt(alone.fills, 10, y));
            }
        }
    );

    it('paints overlapping bars in their stored order with nothing selected', () => {
        const picture = paint({ notes: [chordNote('first', 99), chordNote('second', 100)] });

        const edges = picture.fills.filter((fill) => fill.height === 2 && fill.width === BAR_WIDTH);
        expect(edges.map((fill) => fill.y)).toEqual([99, 100].map((value) => laneYForValue(value, LANE_HEIGHT)));
    });

    it('draws a bar on its own as a gap, a body and an edge, with nothing over them', () => {
        const picture = paint({ notes: [chordNote('only', 100)] });
        const height = LANE_HEIGHT - laneYForValue(100, LANE_HEIGHT);

        expect(picture.fills.slice(-3).map((fill) => [fill.width, fill.height])).toEqual([
            [1, height],
            [BAR_WIDTH, height],
            [BAR_WIDTH, 2],
        ]);
    });
});

describe('hitNoteAtX', () => {
    const hits = (duration: number, x: number): boolean =>
        hitNoteAtX({
            laneNotes: [{ note: { ...chordNote('n', 100), duration }, clipId: 'clip' }],
            mx: x,
            beatWidth: 40,
            selectedNoteIds: new Set(),
        }) !== null;

    const takenOf = (selected: string[]): string | undefined => {
        const chord = ['first', 'second', 'third'].map((id) => ({ note: chordNote(id, 100), clipId: 'clip' }));
        return hitNoteAtX({
            laneNotes: chord,
            mx: SAMPLE_X,
            beatWidth: 40,
            selectedNoteIds: new Set(selected),
        })?.note.id;
    };

    it.each<[string[], string]>([
        [[], 'third'],
        [['first'], 'first'],
        [['first', 'second'], 'second'],
    ])('takes the bar painted on top of a chord with %j selected', (selected, taken) => {
        expect(takenOf(selected)).toBe(taken);
    });

    it('finds a note where its bar is painted', () => {
        expect([0.4, 0.5, 0.5 + BAR_WIDTH, 0.6 + BAR_WIDTH].map((x) => hits(3, x))).toEqual([false, true, true, false]);
    });

    it('keeps a very short note wide enough to press', () => {
        expect([0.5, 4, 4.1].map((x) => hits(0.01, x))).toEqual([true, true, false]);
    });
});
