import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { stubCrustScreenSize } from '../../../__tests__/stubCrustScreenSize';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustCrossoverFrequencies } from '../../helpers/crustCrossoverFrequencies';
import { crustHitRun } from '../../helpers/crustHitRun';
import { CRUST_SPLIT_CLASS_NAME, CRUST_UNDERLAY_CLASS_NAME } from '../../helpers/crustScreenInk';
import { CrustLandScreen } from '../CrustLandScreen';

/** Punchy with 80% transient link, five bands, mid/side. */
const PUNCHY_BUS: Partial<CrustPatch> = {
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};

function renderLand(patch: Partial<CrustPatch> = PUNCHY_BUS, hitHz = 200) {
    const settings = { ...DEFAULT_CRUST_PATCH, ...patch };
    const onMoveHit = vi.fn<(frequencyHz: number) => void>();
    const { container } = render(
        <CrustLandScreen
            run={crustHitRun(settings, { frequencyHz: hitHz, pan: 0 }, 48_000)}
            multiBand={settings.multiBand}
            splitsHz={crustCrossoverFrequencies(settings, 48_000)}
            hitHz={hitHz}
            onMoveHit={onMoveHit}
        />
    );

    return {
        onMoveHit,
        slot: (name: string) => Array.from(container.querySelectorAll(`[data-slot="${name}"]`)),
        picture: screen.getByRole('group', { name: /^What one hit does to the whole spectrum/u }),
        handle: screen.getByRole('slider', { name: 'Frequency of the hit' }),
    };
}

const textsOf = (elements: readonly Element[]): (string | null)[] => elements.map((element) => element.textContent);

/** The theme tokens that gradient stops are painted in, each once. */
const stopTokens = (stops: NodeListOf<Element>): string[] =>
    Array.from(new Set(Array.from(stops, (stop) => stop.getAttribute('stop-color')?.slice(4, -1) ?? '')));

describe('Crust land screen', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('says the most each band takes from the hit, and what the final stage takes', () => {
        const { slot } = renderLand();

        expect(textsOf(slot('band-take'))).toEqual(['0 dB', '0 dB', '−5.8 dB', '0 dB', '0 dB']);
        expect(textsOf(slot('final-stage'))).toEqual(['−0.4 dB']);
        expect(slot('band').map((band) => band.getAttribute('data-catching'))).toEqual([
            'false',
            'false',
            'true',
            'false',
            'false',
        ]);
    });

    it('names the bands, draws a line at each split and prints the splits apart from the round frequencies', () => {
        const { slot, picture } = renderLand();

        const name = '5 bands, split at 32 Hz, 80 Hz, 2 kHz and 8 kHz';
        expect(screen.getByRole('img', { name })).toBeInTheDocument();
        expect(slot('split-line')).toHaveLength(4);
        const splits = Array.from(picture.querySelectorAll('[data-split="true"]'));
        expect(textsOf(splits)).toEqual(['32 Hz', '80 Hz', '2 kHz', '8 kHz']);
        expect(textsOf(Array.from(picture.querySelectorAll('[data-split="false"]')))).toContain('20 kHz');
    });

    it('prints no two figures into each other on a narrow screen, and keeps every line', () => {
        stubCrustScreenSize({ width: 284, height: 340 });
        const { slot, picture } = renderLand();

        const figures = [...slot('band-take'), ...Array.from(picture.querySelectorAll('text[data-split]'))];
        const places = figures.map((figure) => [Number(figure.getAttribute('x')), Number(figure.getAttribute('y'))]);
        const collisions = places.flatMap(([x = 0, y = 0], index) =>
            places.slice(index + 1).filter(([x2 = 0, y2 = 0]) => Math.abs(x2 - x) < 44 && Math.abs(y2 - y) < 11)
        );

        expect(collisions).toEqual([]);
        // 80 Hz stands too near 32 Hz to be named, and 8 kHz too near 2 kHz.
        expect(textsOf(Array.from(picture.querySelectorAll('[data-split="true"]')))).toEqual(['32 Hz', '2 kHz']);
        expect(textsOf(slot('band-take'))).toContain('−5.8 dB');
        expect(slot('split-line')).toHaveLength(4);
        expect(slot('split-foot')).toHaveLength(4);
    });

    it('leaves the far time labels off a narrow screen and prints them on a wide one', () => {
        stubCrustScreenSize({ width: 284, height: 340 });
        renderLand();

        expect(screen.queryByText('200 ms')).toBeNull();
        expect(screen.queryByText('400 ms')).toBeNull();
        expect(screen.getByText('100 ms')).toBeInTheDocument();
        cleanup();

        stubCrustScreenSize({ width: 600, height: 340 });
        renderLand();

        expect(screen.getByText('200 ms')).toBeInTheDocument();
        expect(screen.getByText('400 ms')).toBeInTheDocument();
        expect(screen.getByText('100 ms')).toBeInTheDocument();
    });

    it('draws one band and no split when wideband', () => {
        const { slot } = renderLand({ multiBand: 'wideband' });

        expect(screen.getByRole('img', { name: 'One band from 20 Hz to 20 kHz' })).toBeInTheDocument();
        expect(slot('band')).toHaveLength(1);
        expect(slot('band-take')).toHaveLength(1);
        expect(slot('split-line')).toHaveLength(0);
    });

    it('draws one line for two splits on one frequency, and gives the bands under the scale no figure', () => {
        // The lowest two splits both fall on 20 Hz, where the scale starts.
        const { slot } = renderLand({ multiBand: '5band', crossover1: 20 });

        expect(slot('split-line')).toHaveLength(3);
        expect(slot('band')).toHaveLength(5);
        expect(slot('band-take')).toHaveLength(3);
    });

    it('draws the split feet and band curves after every fill, each over an underlay of the screen', () => {
        const { slot, picture } = renderLand();
        const fills = slot('band-fill');
        const lines = [...slot('split-foot'), ...slot('band')];

        expect(fills).toHaveLength(5);
        expect(lines).toHaveLength(9);
        for (const line of lines) {
            const path = line.getAttribute('d');
            if (path === null) {
                throw new Error('line without a path');
            }

            const underlay = picture.querySelector(`[data-slot="underlays"] path[d="${path}"]`);
            const width = Number(line.getAttribute('stroke-width') ?? 1);

            for (const fill of fills) {
                expect(fill.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
                expect(fill.compareDocumentPosition(underlay?.parentElement ?? line)).toBe(
                    Node.DOCUMENT_POSITION_FOLLOWING
                );
            }
            expect(Number(underlay?.getAttribute('stroke-width'))).toBeGreaterThan(width);
            expect(underlay?.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
            expect(underlay?.parentElement).toHaveClass(...CRUST_UNDERLAY_CLASS_NAME.split(' '));
        }
        // Each foot carries its split on from where the line over the land stops, down to the floor.
        const feet = slot('split-line').map((line) => {
            const path = line.getAttribute('d');
            if (path === null) {
                throw new Error('line without a path');
            }

            const stem = /M([\d.]+) [\d.]+V234$/u.exec(path)?.[1];
            if (stem === undefined) {
                throw new Error('split line without a stem');
            }

            return `M${stem} 234V314`;
        });
        expect(slot('split-foot').map((foot) => foot.getAttribute('d'))).toEqual(feet);
    });

    it.each(THEMES)('keeps a band figure at 4.5:1 where four fills cross under it in the %s theme', (theme) => {
        const { slot } = renderLand();
        const fills = slot('band-fill').map((fill) => ({
            colour: readThemeToken(theme, fill.getAttribute('fill')?.slice(4, -1) ?? ''),
            opacity: Number(fill.getAttribute('opacity')),
        }));
        const strong = Math.max(...fills.map((fill) => fill.opacity));
        const faint = Math.min(...fills.map((fill) => fill.opacity));
        const bed = readThemeToken(theme, '--color-screen');
        const ink = readThemeToken(theme, '--color-text-primary');

        // Only one band can take anything from a hit at one frequency, so only one of the four fills is strong.
        const grounds = [0, 1].flatMap((lowest) => {
            const crossing = fills.slice(lowest, lowest + 4);

            return crossing.map((_, catching) =>
                crossing.reduce((under, fill, band) => mix(fill.colour, under, band === catching ? strong : faint), bed)
            );
        });

        expect(grounds).toHaveLength(8);
        for (const ground of grounds) {
            expect(contrastRatio(ink, ground), ground).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(THEMES)('draws the split lines at 3:1 over the bed and the row tints in the %s theme', (theme) => {
        const { slot, picture } = renderLand();
        const lines = [...slot('split-line'), ...slot('split-foot')];
        const inkPattern = /stroke-\[color-mix\(in_srgb,var\((--[\w-]+)\)_(\d+)%,var\((--[\w-]+)\)\)\]/u;
        const [, top = '', share, base = ''] = inkPattern.exec(lines[0]?.getAttribute('class') ?? '') ?? [];
        const ink = mix(readThemeToken(theme, top), readThemeToken(theme, base), Number(share) / 100);

        const bed = readThemeToken(theme, '--color-screen');
        const rowTints = Array.from(picture.querySelectorAll('[data-slot="land-rows"] path[fill^="url("]'));
        const strongest = Math.max(...rowTints.map((tint) => Number(tint.getAttribute('opacity'))));
        const tinted = stopTokens(picture.querySelectorAll('[id$="-tint"] stop')).map((token) =>
            mix(readThemeToken(theme, token), bed, strongest)
        );

        expect(lines).toHaveLength(8);
        for (const line of lines) {
            expect(line).toHaveAttribute('class', CRUST_SPLIT_CLASS_NAME);
        }
        // Below the land the underlay is all a foot lies on, and it is the screen's bed.
        for (const ground of [bed, ...tinted]) {
            expect(contrastRatio(ink, ground), ground).toBeGreaterThanOrEqual(3);
        }
    });

    it('draws the gain over time as rows from the back to the front', () => {
        const { slot } = renderLand();

        const starts = slot('land-row').map((row) => Number(row.getAttribute('d')?.slice(1).split(' ')[0]));

        expect(starts).toHaveLength(41);
        // Each row starts further out than the one behind it, so they are drawn back to front.
        expect(starts).toEqual(starts.toSorted((first, second) => second - first));
        expect(starts.at(-1)).toBe(60);
    });

    describe.each(THEMES)('in the %s theme', (theme) => {
        it.each([
            ['5band', 5],
            ['wideband', 1],
        ] as const)('draws every %s row line at 3:1 or better, fainter the later it is', (multiBand, colourCount) => {
            const { slot, picture } = renderLand({ ...PUNCHY_BUS, multiBand });
            const rows = slot('land-row');
            const bed = readThemeToken(theme, '--color-screen');
            const colours = stopTokens(picture.querySelectorAll('[id$="-wash"] stop'));
            // A row's line lies on the screen's bed and on the tint under it, which shades between two colours.
            const tints = stopTokens(picture.querySelectorAll('[id$="-tint"] stop'));
            const opacities = rows.map((row) => Number(row.getAttribute('opacity')));
            // The back row has no tint under it, so it lies on the bed alone.
            const tintAlphas = rows.map((row) =>
                Number(row.parentElement?.querySelector('path[fill^="url("]')?.getAttribute('opacity') ?? 0)
            );

            expect(rows).toHaveLength(41);
            expect(colours).toHaveLength(colourCount);
            expect(tints).toEqual(['--color-device-crust', '--color-screen-reduction']);
            expect(picture.querySelectorAll('[data-slot="land-rows"] path[fill^="url("]')).toHaveLength(40);
            const tintColours = tints.map((token) => readThemeToken(theme, token));
            for (const [index, opacity] of opacities.entries()) {
                const alpha = tintAlphas[index] ?? 0;
                const grounds = [bed, ...tintColours.map((tint) => mix(tint, bed, alpha))];
                // The next row's fill paints over half of this line, and over the ground beside that half.
                const nextAlpha = tintAlphas[index + 1] ?? 0;

                for (const token of colours) {
                    const colour = readThemeToken(theme, token);
                    for (const ground of grounds) {
                        const line = mix(colour, ground, opacity);
                        const covered = tintColours.map((tint) =>
                            contrastRatio(mix(tint, line, nextAlpha), mix(tint, ground, nextAlpha))
                        );
                        const ratio = Math.min(contrastRatio(line, ground), ...covered);
                        expect(ratio, `${token} at ${opacity} on ${ground}`).toBeGreaterThanOrEqual(3);
                    }
                }
            }
            // The rows run from the latest to the earliest.
            expect(opacities).toEqual([...new Set(opacities)].sort((first, second) => first - second));
        });
    });

    it('says where the hit lies', () => {
        const { handle } = renderLand(PUNCHY_BUS, 1_500);

        expect(handle).toHaveAttribute('aria-valuemin', '20');
        expect(handle).toHaveAttribute('aria-valuemax', '20000');
        expect(handle).toHaveAttribute('aria-valuenow', '1500');
        expect(handle).toHaveAttribute('aria-valuetext', '1.5 kHz');
    });

    it.each([
        ['ArrowRight', 211.89],
        ['ArrowLeft', 188.77],
        ['PageUp', 400],
        ['PageDown', 100],
        ['Home', 20],
        ['End', 20_000],
    ])('moves a 200 Hz hit with %s', (key, expected) => {
        const { handle, onMoveHit } = renderLand();

        fireEvent.keyDown(handle, { key });

        expect(onMoveHit).toHaveBeenCalledExactlyOnceWith(expect.closeTo(expected, 1));
    });

    it('moves the hit to the frequency a drag points at, and no further than the scale', () => {
        const { picture, onMoveHit } = renderLand();
        // 1 kHz stands 1.699 of the three decades along the 1048 px scale that starts at 60.
        const oneKilohertz = 60 + (1_048 * Math.log10(1_000 / 20)) / 3;

        fireEvent.pointerDown(picture, { pointerId: 1, button: 0, clientX: oneKilohertz, clientY: 100 });

        expect(onMoveHit).toHaveBeenLastCalledWith(expect.closeTo(1_000, 0));

        fireEvent.pointerMove(picture, { pointerId: 1, clientX: 0, clientY: 100 });

        expect(onMoveHit).toHaveBeenLastCalledWith(20);
    });
});
