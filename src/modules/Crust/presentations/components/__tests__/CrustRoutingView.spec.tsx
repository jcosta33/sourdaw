import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustRoutingView } from '../CrustRoutingView';

function renderRouting(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
    const rendered = render(
        <div data-device-editor="" tabIndex={-1}>
            <CrustRoutingView patch={{ ...DEFAULT_CRUST_PATCH, ...patch }} setParam={setParam} />
        </div>
    );

    return {
        ...rendered,
        setParam,
        rerenderPatch: (nextPatch: Partial<CrustPatch>) =>
            rendered.rerender(
                <div data-device-editor="" tabIndex={-1}>
                    <CrustRoutingView patch={{ ...DEFAULT_CRUST_PATCH, ...nextPatch }} setParam={setParam} />
                </div>
            ),
    };
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

/** The height a style's drawn line stands at, at one of its 200 points. */
function curveHeight(style: string, point: number): number {
    const line = choice('Limiter style', style).querySelector('[data-slot="curve-line"]');
    const drawn = line?.getAttribute('d')?.slice(1).split(' L')[point]?.split(' ')[1];
    if (drawn === undefined) {
        throw new Error(`The ${style} row draws no point ${point}`);
    }
    return Number(drawn);
}

describe('Crust Routing view', () => {
    it('marks the chosen style and writes the style alone', () => {
        const { setParam } = renderRouting({ style: 'punchy', algorithm: 'punchy' });

        expect(choice('Limiter style', 'Punchy')).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(choice('Limiter style', 'Loud'));

        // The engine write picks the algorithm that goes with a style, so a second write here would repeat it.
        expect(setParam).toHaveBeenCalledExactlyOnceWith('style', 'loud');
    });

    it('presses the style whose algorithm the patch runs, not the style field', () => {
        renderRouting({ style: 'transparent', algorithm: 'wall' });

        expect(choice('Limiter style', 'Loud')).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'false');
        expect(choice('Limiter style', 'Punchy')).toHaveAttribute('aria-pressed', 'false');
    });

    it('presses no style when the patch runs an algorithm no style picks', () => {
        renderRouting({ style: 'loud', algorithm: 'aggressive' });

        expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'false');
        expect(choice('Limiter style', 'Punchy')).toHaveAttribute('aria-pressed', 'false');
        expect(choice('Limiter style', 'Loud')).toHaveAttribute('aria-pressed', 'false');
    });

    it.each(['Transparent', 'Punchy', 'Loud'] as const)('names the %s style in a list row', (name) => {
        renderRouting();

        expect(choice('Limiter style', name)).toHaveAccessibleName(name);
        expect(choice('Limiter style', name)).toHaveClass('h-7');
    });

    // A point at -x dB stands 4 + 4.2x down the drawing.
    it.each([
        ['Transparent', 24.202],
        ['Punchy', 14.832],
        ['Loud', 10.523],
    ] as const)('draws the %s row with the algorithm its style picks', (name, height) => {
        renderRouting();

        expect(curveHeight(name, 60)).toBeCloseTo(height, 1);
    });

    it('redraws the curves for the patch timing', () => {
        const { rerenderPatch } = renderRouting();
        expect(curveHeight('Punchy', 199)).toBeCloseTo(4.025, 1);

        rerenderPatch({ releaseAuto: false, release: 500 });

        expect(curveHeight('Punchy', 199)).toBeCloseTo(14.206, 1);
    });

    it('redraws the curves for a manual attack and a longer look-ahead', () => {
        const { rerenderPatch } = renderRouting();
        expect(curveHeight('Punchy', 13)).toBeCloseTo(4, 1);

        rerenderPatch({ attackAuto: false, attack: 5, lookahead: 8 });

        // Point 13 is sample 1560, 19 samples into a 240 sample ramp: 1 - 19/240, about -0.716 dB.
        expect(curveHeight('Punchy', 13)).toBeCloseTo(7.009, 1);
    });

    it('shows the splits the patch makes', () => {
        const { rerenderPatch } = renderRouting();
        expect(screen.getByRole('img', { name: 'One band from 20 Hz to 20 kHz' })).toBeInTheDocument();

        rerenderPatch({ multiBand: '3band', crossover1: 120, crossover2: 4_000 });

        expect(screen.getByRole('img', { name: '3 bands, split at 120 Hz and 4 kHz' })).toBeInTheDocument();
    });

    it('reads Style, Stereo, Bands and Dither in that order', () => {
        renderRouting();

        const headings = screen.getAllByRole('heading', { level: 2 });

        expect(headings.map((heading) => heading.textContent)).toEqual(['Style', 'Stereo', 'Bands', 'Dither']);
    });

    it('takes the keyboard through the controls in the order they read', () => {
        const { container } = renderRouting();

        const controls = Array.from(container.querySelectorAll('button, select'), (control) =>
            control instanceof HTMLSelectElement ? control.getAttribute('aria-label') : control.textContent
        );

        expect(controls).toEqual([
            'Transparent',
            'Punchy',
            'Loud',
            'Stereo',
            'Mid/Side',
            'Wideband',
            '3 bands',
            '5 bands',
            'Dither mode',
        ]);
    });

    it.each([
        ['Bands', '3 bands', 'multiBand', '3band'],
        ['Bands', '5 bands', 'multiBand', '5band'],
        ['Bands', 'Wideband', 'multiBand', 'wideband'],
        ['Stereo mode', 'Mid/Side', 'stereoMode', 'ms'],
        ['Stereo mode', 'Stereo', 'stereoMode', 'stereo'],
    ] as const)('writes the %s choice %s', (group, name, key, value) => {
        const { setParam } = renderRouting();

        fireEvent.click(choice(group, name));

        expect(setParam).toHaveBeenCalledExactlyOnceWith(key, value);
    });

    it('writes the dither selection', () => {
        const { setParam } = renderRouting();

        fireEvent.change(screen.getByRole('combobox', { name: 'Dither mode' }), { target: { value: 'powr2' } });

        expect(setParam).toHaveBeenCalledExactlyOnceWith('dither', 'powr2');
    });

    it('prints every section name in an opaque foreground', () => {
        renderRouting({ dither: 'powr1' });

        for (const name of ['Style', 'Bands', 'Stereo', 'Dither']) {
            const heading = screen.getByRole('heading', { level: 2, name });
            expect(heading, name).toHaveClass('text-text-tertiary');
            expect(heading.className, name).not.toMatch(/text-text-tertiary\//u);
        }
    });

    it('hands the focus to the device window when the focused bit depth goes with its dither', () => {
        const { container, rerenderPatch } = renderRouting({ dither: 'powr2' });
        const key = screen.getByRole('button', { name: '32-bit' });
        key.focus();
        expect(key).toHaveFocus();

        rerenderPatch({ dither: 'off' });

        expect(screen.queryByRole('group', { name: 'Output bit depth' })).not.toBeInTheDocument();
        expect(container.querySelector('[data-device-editor]')).toHaveFocus();
    });
});
