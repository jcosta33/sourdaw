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

describe('Crust Routing view', () => {
    it('marks the chosen style and writes the style alone', () => {
        const { setParam } = renderRouting({ style: 'punchy' });

        expect(choice('Limiter style', 'Punchy')).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(choice('Limiter style', 'Loud'));

        // The engine write picks the algorithm that goes with a style, so a second write here would repeat it.
        expect(setParam).toHaveBeenCalledExactlyOnceWith('style', 'loud');
    });

    it.each([
        ['transparent', 'Preserves dynamics for any mix'],
        ['punchy', 'Snap & punch for rhythmic mixes'],
        ['loud', 'Maximum loudness'],
    ] as const)('describes the %s style beside its keys', (style, description) => {
        renderRouting({ style });

        expect(screen.getByText(description)).toBeInTheDocument();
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

    it('prints every row name in an opaque foreground', () => {
        renderRouting({ dither: 'powr1' });

        for (const name of ['Style', 'Bands', 'Stereo', 'Dither', 'Bit depth']) {
            const label = screen.getByText(name, { selector: 'span' });
            expect(label, name).toHaveClass('text-muted-foreground');
            expect(label.className, name).not.toMatch(/text-muted-foreground\//u);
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
