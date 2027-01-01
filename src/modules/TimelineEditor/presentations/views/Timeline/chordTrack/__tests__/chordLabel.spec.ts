import { describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import {
    fitChordLabel,
    getChordDisplayName,
    getChordEventName,
    getShownRootNames,
    measureChordLabel,
} from '../chordLabel';
import { type ChordQuality } from '../chordTrackModel';

const sixPxEach = (text: string): number => text.length * 6;
const estimate = (text: string): number => text.length * 6.5;

/** Every quality, so the compiler refuses a new one until it is listed, with the name shown on F. */
const DISPLAY_NAME_BY_QUALITY: Record<ChordQuality, string> = {
    major: 'F',
    minor: 'Fm',
    dim: 'Fdim',
    aug: 'Faug',
    sus2: 'Fsus2',
    sus4: 'Fsus4',
    '7': 'F7',
    maj7: 'Fmaj7',
    min7: 'Fm7',
    dim7: 'Fdim7',
    aug7: 'Faug7',
    '6': 'F6',
    min6: 'Fm6',
    '9': 'F9',
    add9: 'Fadd9',
    min9: 'Fm9',
    '7sus4': 'F7sus4',
};

/** The shorter symbol of each quality that has one. */
const SHORT_FORM_BY_QUALITY: Partial<Record<ChordQuality, string>> = {
    dim: 'F°',
    dim7: 'F°7',
    aug: 'F+',
    aug7: 'F+7',
    maj7: 'FM7',
    sus4: 'Fsus',
};

const QUALITIES = Object.keys(DISPLAY_NAME_BY_QUALITY) as ChordQuality[];

describe('getChordDisplayName', () => {
    it.each(Object.entries(DISPLAY_NAME_BY_QUALITY) as [ChordQuality, string][])(
        'names a %s chord on F as %s',
        (quality, name) => {
            expect(getChordDisplayName('F', quality)).toBe(name);
        }
    );

    it('keeps a sharp root as a sharp', () => {
        expect(getChordDisplayName('A#', 'min7')).toBe('A#m7');
    });
});

describe('getChordEventName', () => {
    const chord = (root: number, quality: ChordQuality) => ({ id: 'c1', beat: 0, duration: 4, root, quality });

    it('spells roots with sharps when useFlats is false', () => {
        expect(getChordEventName(chord(1, 'maj7'), false)).toBe('C#maj7');
        expect(getChordEventName(chord(8, 'major'), false)).toBe('G#');
    });

    it('spells roots with the flat sign when useFlats is true', () => {
        expect(getChordEventName(chord(1, 'maj7'), true)).toBe('D♭maj7');
        expect(getChordEventName(chord(8, 'major'), true)).toBe('A♭');
        expect(getChordEventName(chord(3, 'major'), true)).toBe('E♭');
        expect(getChordEventName(chord(10, 'min7'), true)).toBe('B♭m7');
    });

    it('leaves a B root and the letters of a quality as they are', () => {
        expect(getChordEventName(chord(11, 'major'), true)).toBe('B');
        expect(getChordEventName(chord(11, 'dim'), true)).toBe('Bdim');
    });
});

describe('getShownRootNames', () => {
    it('lists the flat roots with the flat sign', () => {
        expect(getShownRootNames(true)).toEqual(['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B']);
    });

    it('keeps sharps as "#"', () => {
        expect(getShownRootNames(false)).toEqual(['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']);
    });
});

describe('fitChordLabel', () => {
    it('shows only a whole name or short symbol that fits, never a bare root or a cut name', () => {
        const breaks: string[] = [];

        for (const quality of QUALITIES) {
            const allowed = [DISPLAY_NAME_BY_QUALITY[quality], SHORT_FORM_BY_QUALITY[quality], ''];
            for (let width = 0; width <= 80; width += 1) {
                const label = fitChordLabel({ rootName: 'F', quality }, width, estimate);
                const tooWide = label !== '' && estimate(label) > width;
                if (tooWide || !allowed.includes(label)) {
                    breaks.push(`${quality} at ${width}px shows "${label}"`);
                }
            }
        }

        expect(breaks).toEqual([]);
    });

    it('gives no label to two different qualities', () => {
        const qualityByLabel = new Map<string, ChordQuality>();
        const shared = new Set<string>();

        for (const quality of QUALITIES) {
            for (let width = 0; width <= 80; width += 1) {
                const label = fitChordLabel({ rootName: 'F', quality }, width, estimate);
                if (label === '') {
                    continue;
                }
                const other = qualityByLabel.get(label) ?? quality;
                if (other !== quality) {
                    shared.add(`${other} and ${quality} both show "${label}"`);
                }
                qualityByLabel.set(label, quality);
            }
        }

        expect([...shared]).toEqual([]);
    });

    const fDiminished = { rootName: 'F', quality: 'dim' } as const;

    it('shows the full name where it fits', () => {
        expect(fitChordLabel(fDiminished, 24, sixPxEach)).toBe('Fdim');
    });

    it('shows the short symbol where only that fits', () => {
        expect(fitChordLabel(fDiminished, 23, sixPxEach)).toBe('F°');
        expect(fitChordLabel(fDiminished, 12, sixPxEach)).toBe('F°');
    });

    it('shows nothing where no form fits', () => {
        expect(fitChordLabel(fDiminished, 11, sixPxEach)).toBe('');
    });

    it.each(Object.entries(SHORT_FORM_BY_QUALITY) as [ChordQuality, string][])(
        'marks a narrow %s chord as %s',
        (quality, label) => {
            expect(fitChordLabel({ rootName: 'F', quality }, label.length * 6, sixPxEach)).toBe(label);
        }
    );

    it('leaves a chip empty for a quality with no shorter symbol that does not fit', () => {
        expect(fitChordLabel({ rootName: 'F', quality: 'add9' }, 29, sixPxEach)).toBe('');
    });

    it('shows a minor chord in its short form where it fits, and nothing below that', () => {
        expect(fitChordLabel({ rootName: 'F', quality: 'minor' }, 12, sixPxEach)).toBe('Fm');
        expect(fitChordLabel({ rootName: 'F', quality: 'minor' }, 11, sixPxEach)).toBe('');
    });
});

describe('measureChordLabel', () => {
    it("measures in the app's sans face, at the size and weight of the chip", () => {
        document.documentElement.style.setProperty('--font-sans', 'Menlo, monospace');
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d')!;
        const fonts: string[] = [];
        const measureSpy = vi.spyOn(context, 'measureText').mockImplementation(() => {
            fonts.push(context.font);
            return { width: 12 } as TextMetrics;
        });
        try {
            expect(measureChordLabel('Gsus2', 1)).toBe(12);
            expect(fonts).toEqual(['500 11px Menlo, monospace']);
        } finally {
            measureSpy.mockRestore();
            document.documentElement.style.removeProperty('--font-sans');
            resetResolvedTokenCache();
        }
    });

    it('keeps a width until a later font load makes it stale', () => {
        const context = document.createElement('canvas').getContext('2d')!;
        let width = 20;
        const measureSpy = vi.spyOn(context, 'measureText').mockImplementation(() => ({ width }) as TextMetrics);
        try {
            expect(measureChordLabel('Asus2', 2)).toBe(20);
            width = 30;
            expect(measureChordLabel('Asus2', 2)).toBe(20);
            expect(measureChordLabel('Asus2', 3)).toBe(30);
        } finally {
            measureSpy.mockRestore();
        }
    });
});
