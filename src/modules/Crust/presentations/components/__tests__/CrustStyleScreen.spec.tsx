import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { algorithmOfStyle } from '../../../models/CrustStyle';
import { crustGainDb, crustHitFrame, crustHitRun } from '../../helpers/crustHitRun';
import { crustStyleRuns } from '../../helpers/crustStyleRuns';
import { CrustStyleScreen } from '../CrustStyleScreen';

/** Gives the screen a width of its own, which jsdom lays nothing out to measure. */
function stubScreenWidth(width: number): void {
    class ResizeObserverStub {
        constructor(private readonly report: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
        observe(): void {
            this.report([{ contentRect: { width, height: 148 } }]);
        }
        disconnect(): void {}
    }

    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
}

/** Punchy with 80% transient link, five bands, mid/side. */
const PUNCHY_BUS: Partial<CrustPatch> = {
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};

function renderStyles(patch: Partial<CrustPatch> = PUNCHY_BUS) {
    const styles = crustStyleRuns({ ...DEFAULT_CRUST_PATCH, ...patch }, { frequencyHz: 200, pan: 0 }, 48_000);
    const { container } = render(<CrustStyleScreen styles={styles} />);

    return {
        picture: screen.getByRole('img', { name: /^How each style lets go after the hit:/u }),
        times: () => Array.from(container.querySelectorAll('[data-slot="recovery"]')),
        curves: () => Array.from(container.querySelectorAll('[data-slot="recovery-curve"]')),
    };
}

describe('Crust style screen', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('gives each style its curve and its time, with the running one marked', () => {
        const { picture, times, curves } = renderStyles();

        expect(picture).toHaveAccessibleName(
            'How each style lets go after the hit: Transparent 314 ms, Punchy 56 ms, Loud 17 ms'
        );
        expect(times().map((time) => time.textContent)).toEqual(['Transparent314 ms', 'Punchy56 ms', 'Loud17 ms']);
        expect(times().map((time) => time.getAttribute('data-chosen'))).toEqual(['false', 'true', 'false']);
        expect(curves()).toHaveLength(3);
        expect(new Set(curves().map((curve) => curve.getAttribute('d'))).size).toBe(3);
    });

    // The running curve is drawn last, after the other two in their own order.
    it.each([
        ['transparent', 0],
        ['punchy', 2],
        ['loud', 1],
    ] as const)('draws the %s curve with the algorithm its style picks', (style, place) => {
        const { curves } = renderStyles();
        const settings = { ...DEFAULT_CRUST_PATCH, ...PUNCHY_BUS, algorithm: algorithmOfStyle(style) };
        const run = crustHitRun(settings, { frequencyHz: 200, pan: 0 }, 48_000);
        const db = crustGainDb(run, crustHitFrame(run, 20), run.hitResponses);

        // The path has a point for each millisecond from 50 before the hit ends, so the 71st is 20 ms after it.
        const height = curves()[place]?.getAttribute('d')?.slice(1).split('L')[70]?.split(' ')[1];

        // 0 dB stands 20 down the screen, and each dB under it 15 further.
        expect(height).toBe((20 - db * 15).toFixed(1));
    });

    it('adds the running algorithm where no style stands for it, and marks no style', () => {
        const { times, curves } = renderStyles({ ...PUNCHY_BUS, algorithm: 'aggressive' });

        expect(times()).toHaveLength(4);
        expect(times()[3]).toHaveTextContent('Aggressive');
        expect(times().map((time) => time.getAttribute('data-chosen'))).toEqual(['false', 'false', 'false', 'true']);
        expect(curves()).toHaveLength(4);
    });

    it('says when a style is still more than 1 dB short after a second', () => {
        const { times } = renderStyles({ releaseAuto: false, release: 1_000 });

        expect(times()[0]).toHaveTextContent('over 1 s');
    });

    it.each([900, 285])('draws nothing of the plot under the legend on a %i px screen', (width) => {
        stubScreenWidth(width);
        // A release this slow keeps the curve low right up to the last time the plot shows.
        const { picture, times } = renderStyles({ releaseAuto: false, release: 1_000 });

        const legendEdge = Math.min(...times().map((time) => Number(time.querySelector('text')?.getAttribute('x'))));
        const paths = Array.from(picture.querySelectorAll('path'), (path) => path.getAttribute('d') ?? '');
        // Each move, line and horizontal command names its x first.
        const xs = paths.flatMap((path) => Array.from(path.matchAll(/[MLH](-?[\d.]+)/gu), (match) => Number(match[1])));

        // Three curves, the fill, three level lines and five time lines.
        expect(paths).toHaveLength(12);
        expect(legendEdge).toBeLessThan(width);
        expect(Math.max(...xs)).toBeLessThan(legendEdge);
    });

    it.each([
        [900, ['0', '100', '200', '300', '400 ms']],
        [366, ['0', '200', '400 ms']],
        [260, ['0', '400 ms']],
    ])('names only times that stand apart on a %i px screen', (width, expected) => {
        stubScreenWidth(width);
        const { picture } = renderStyles();

        const labels = Array.from(picture.querySelectorAll('[data-slot="time-label"]'), (label) => label.textContent);

        expect(labels).toEqual(expected);
    });
});
