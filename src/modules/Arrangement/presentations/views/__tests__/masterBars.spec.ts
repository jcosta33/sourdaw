import { describe, expect, it } from 'vitest';

import {
    getMasterBarLevel,
    getMasterBarPixelHeight,
    getMasterBarRoom,
    getMasterBars,
    getMasterBarsKeyLeft,
    type MasterBar,
} from '../masterBars';

/** An analyser of 128 bins whose named bins are lit. */
const spectrumWith = (bins: Record<number, number>): Uint8Array => {
    const spectrum = new Uint8Array(128);
    for (const [bin, value] of Object.entries(bins)) {
        spectrum[Number(bin)] = value;
    }
    return spectrum;
};

const barOf = (bars: readonly MasterBar[], index: number): MasterBar => {
    const bar = bars[index];
    if (!bar) {
        throw new RangeError(`no bar ${String(index)}`);
    }
    return bar;
};

/** The bars whose level is above nothing, by index. */
const litBars = (bars: readonly MasterBar[], spectrum: Uint8Array, sampleRate: number): number[] =>
    bars.flatMap((bar, index) => (getMasterBarLevel(bar, spectrum, sampleRate) > 0 ? [index] : []));

describe('getMasterBars', () => {
    // Where the first of the two keys that always show stands, in bands of 246, 160 and 136 px.
    it.each([
        { band: 246, keyLeft: 162, count: 47 },
        { band: 160, keyLeft: 84, count: 21 },
        { band: 136, keyLeft: 80, count: 20 },
    ])('fits $count bars into a band of $band px, 8px clear of the keys', ({ keyLeft, count }) => {
        const bars = getMasterBars(keyLeft);

        expect(bars).toHaveLength(count);
        expect(bars.map((bar) => bar.x)).toEqual(Array.from({ length: count }, (_, index) => 12 + index * 3));
        expect(barOf(bars, count - 1).x + 2).toBeLessThanOrEqual(keyLeft - 8);
        expect(barOf(bars, count - 1).x + 3 + 2).toBeGreaterThan(keyLeft - 8);
    });

    it('draws no more than 51 bars, and none where the keys leave no room', () => {
        expect(getMasterBars(400)).toHaveLength(51);
        expect(getMasterBars(0)).toEqual([]);
        expect(getMasterBars(21)).toEqual([]);
        expect(getMasterBars(22)).toHaveLength(1);
    });

    it.each([162, 84, 80, 400])('spans 30 Hz to 18 kHz logarithmically with the key at %d', (keyLeft) => {
        const bars = getMasterBars(keyLeft);
        const ratio = 600 ** (1 / bars.length);

        expect(barOf(bars, 0).lowHz).toBeCloseTo(30, 6);
        expect(barOf(bars, bars.length - 1).highHz).toBeCloseTo(18_000, 6);
        for (const [index, bar] of bars.entries()) {
            expect(bar.highHz / bar.lowHz).toBeCloseTo(ratio, 6);
            expect(bar.lowHz).toBeCloseTo(30 * ratio ** index, 6);
        }
    });
});

describe('getMasterBarsKeyLeft', () => {
    // A band of 43px, whose bars' room starts 28px down.
    it.each([
        { key: 'centred in the band', optionsKey: { left: 120, top: 9, height: 26 }, keyLeft: 120 },
        { key: 'at the top, over the bars', optionsKey: { left: 4, top: 0, height: 26 }, keyLeft: 162 },
        { key: 'ending where the room starts', optionsKey: { left: 120, top: 2, height: 26 }, keyLeft: 162 },
        { key: 'out of sight', optionsKey: null, keyLeft: 162 },
    ])('gives $keyLeft with the options key $key', ({ optionsKey, keyLeft }) => {
        expect(getMasterBarsKeyLeft({ automationKeyLeft: 162, optionsKey, barsTop: 28 })).toBe(keyLeft);
    });
});

describe('getMasterBarLevel', () => {
    const bars = getMasterBars(400);

    it.each([
        // 187.5 Hz a bin: bin 40 is 7500 Hz.
        { sampleRate: 48_000, bin: 40 },
        // 93.75 Hz a bin: the same bin is 3750 Hz, in a lower bar.
        { sampleRate: 24_000, bin: 40 },
    ])('lights the bar whose range holds the bin at $sampleRate Hz', ({ sampleRate, bin }) => {
        const hz = bin * (sampleRate / 256);
        const holding = bars.findIndex((bar) => bar.lowHz <= hz && hz < bar.highHz);

        const lit = litBars(bars, spectrumWith({ [bin]: 255 }), sampleRate);

        expect(lit).toContain(holding);
        expect(getMasterBarLevel(barOf(bars, holding), spectrumWith({ [bin]: 255 }), sampleRate)).toBe(1);
    });

    it('takes the highest bin of its range', () => {
        const top = barOf(bars, 50);
        const inside = Array.from({ length: 128 }, (_, bin) => bin).filter(
            (bin) => bin * 187.5 >= top.lowHz && bin * 187.5 < top.highHz
        );
        expect(inside.length).toBeGreaterThan(2);
        const [first, second, third] = inside;

        const spectrum = spectrumWith({ [first ?? 0]: 30, [second ?? 0]: 204, [third ?? 0]: 90 });

        expect(getMasterBarLevel(top, spectrum, 48_000)).toBeCloseTo(204 / 255, 10);
    });

    it('reads between the two bins around a range that holds none', () => {
        const bar = { x: 12, lowHz: 230, highHz: 250 };
        const middle = Math.sqrt(230 * 250) / 187.5;

        const level = getMasterBarLevel(bar, spectrumWith({ 1: 100, 2: 200 }), 48_000);

        expect(level).toBeCloseTo((100 + 100 * (middle - 1)) / 255, 10);
    });

    it('is empty over the Nyquist frequency', () => {
        const spectrum = new Uint8Array(128).fill(255);

        const lit = litBars(bars, spectrum, 22_050);

        expect(lit).toEqual(bars.flatMap((bar, index) => (bar.lowHz < 11_025 ? [index] : [])));
        expect(lit.length).toBeLessThan(bars.length);
    });
});

describe('getMasterBarRoom', () => {
    it.each([
        { height: 22, room: null },
        { height: 33, room: null },
        { height: 34, room: 6 },
        { height: 43, room: 15 },
        { height: 62, room: 34 },
        { height: 120, room: 34 },
    ])('gives $room in a band of $height px', ({ height, room }) => {
        expect(getMasterBarRoom(height)).toBe(room);
    });
});

describe('getMasterBarPixelHeight', () => {
    it.each([
        { level: 0, dpr: 1, pixels: 2 },
        { level: 0, dpr: 2, pixels: 3 },
        { level: 0.5, dpr: 1, pixels: 17 },
        { level: 0.51, dpr: 2, pixels: 35 },
        { level: 1, dpr: 2, pixels: 68 },
    ])('gives $pixels device pixels for level $level at $dpr', ({ level, dpr, pixels }) => {
        expect(getMasterBarPixelHeight(level, 34, dpr)).toBe(pixels);
    });
});
