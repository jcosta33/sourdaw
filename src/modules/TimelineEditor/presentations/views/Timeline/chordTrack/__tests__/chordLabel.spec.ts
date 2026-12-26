import { describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { fitChordLabel, measureChordLabel } from '../chordLabel';
import { type ChordQuality } from '../chordTrackModel';

const sixPxEach = (text: string): number => text.length * 6;
const estimate = (text: string): number => text.length * 6.5;

/** Every quality, so the compiler refuses a new one until it is listed; null where it has no short symbol. */
const SHORT_SUFFIX_BY_QUALITY: Record<ChordQuality, string | null> = {
    major: null,
    minor: 'm',
    dim: '°',
    aug: '+',
    sus2: null,
    sus4: 'sus',
    '7': null,
    maj7: 'M7',
    min7: 'm7',
    dim7: '°7',
    aug7: '+7',
    '6': null,
    min6: 'm6',
    '9': null,
    add9: null,
    min9: 'm9',
    '7sus4': null,
};

const fMinor = { fullName: 'Fminor', rootName: 'F', quality: 'minor' } as const;

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

describe('measureChordLabel', () => {
    it('measures in the app font, and again once a new font revision arrives', () => {
        let advance = 6;
        const context = {
            font: '',
            measureText: (text: string) => ({ width: text.length * advance }),
        };
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        const getContext = vi
            .spyOn(proto, 'getContext')
            .mockReturnValue(context as unknown as CanvasRenderingContext2D);
        document.documentElement.style.setProperty('--font-sans', 'Barlow, sans-serif');
        resetResolvedTokenCache();

        try {
            expect(measureChordLabel('Fm', 0)).toBe(12);
            expect(context.font).toBe('500 11px Barlow, sans-serif');

            advance = 7;
            expect(measureChordLabel('Fm', 0)).toBe(12);
            expect(measureChordLabel('Fm', 1)).toBe(14);
        } finally {
            getContext.mockRestore();
            document.documentElement.style.removeProperty('--font-sans');
            resetResolvedTokenCache();
        }
    });
});

describe('fitChordLabel', () => {
    it('never shows a bare root for a chord that is not major, nor a form wider than its block', () => {
        const widths = Array.from({ length: 81 }, (_, width) => width);
        const breaks: string[] = [];

        for (const [quality, shortSuffix] of Object.entries(SHORT_SUFFIX_BY_QUALITY) as [
            ChordQuality,
            string | null,
        ][]) {
            for (const rootName of ['C', 'C#', 'F', 'A#']) {
                const isMajor = quality === 'major';
                const fullName = isMajor ? rootName : `${rootName}${quality}`;
                const allowed = [fullName, ''];
                if (shortSuffix !== null) {
                    allowed.push(`${rootName}${shortSuffix}`);
                }
                if (!isMajor) {
                    allowed.push(`${rootName}…`);
                }
                for (const width of widths) {
                    const label = fitChordLabel({ fullName, rootName, quality }, width, estimate);
                    const bareRoot = !isMajor && label === rootName;
                    const tooWide = label !== '' && estimate(label) > width;
                    if (bareRoot || tooWide || !allowed.includes(label)) {
                        breaks.push(`${fullName} at ${width}px shows "${label}"`);
                    }
                }
            }
        }

        expect(breaks).toEqual([]);
    });

    it('gives no label but "root…" to two different qualities', () => {
        const qualityByLabel = new Map<string, ChordQuality>();
        const shared = new Set<string>();

        for (const quality of Object.keys(SHORT_SUFFIX_BY_QUALITY) as ChordQuality[]) {
            const fullName = quality === 'major' ? 'F' : `F${quality}`;
            for (let width = 0; width <= 80; width += 1) {
                const label = fitChordLabel({ fullName, rootName: 'F', quality }, width, estimate);
                if (label === '' || label === 'F…') {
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

    it('shows the full name where it fits', () => {
        expect(fitChordLabel(fMinor, 36, sixPxEach)).toBe('Fminor');
    });

    it('shows the short symbol where only that fits', () => {
        expect(fitChordLabel(fMinor, 35, sixPxEach)).toBe('Fm');
        expect(fitChordLabel(fMinor, 12, sixPxEach)).toBe('Fm');
    });

    it('shows nothing where no form fits', () => {
        expect(fitChordLabel(fMinor, 11, sixPxEach)).toBe('');
    });

    it.each([
        ['dim', 'F°'],
        ['dim7', 'F°7'],
        ['aug', 'F+'],
        ['aug7', 'F+7'],
        ['sus2', 'F…'],
        ['sus4', 'Fsus'],
    ] as const)('marks a narrow %s chord as %s', (quality, label) => {
        const chord = { fullName: `F${quality}`, rootName: 'F', quality };

        expect(fitChordLabel(chord, label.length * 6, sixPxEach)).toBe(label);
    });

    it('goes from the full name to the root with an ellipsis for a quality with no shorter symbol', () => {
        const fAddNine = { fullName: 'Fadd9', rootName: 'F', quality: 'add9' } as const;

        expect(fitChordLabel(fAddNine, 29, sixPxEach)).toBe('F…');
    });
});
