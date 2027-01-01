import { type ReactElement, useState } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CRUST_HIT_AT_REST } from '../../helpers/crustHitMoves';
import { CrustRoutingView } from '../CrustRoutingView';

type SetParam = (key: keyof CrustPatch, value: unknown) => void;

/** The view with the hit held the way the panel holds it. */
const Routing = ({ patch, setParam }: { patch: Partial<CrustPatch>; setParam: SetParam }): ReactElement => {
    const [hit, setHit] = useState(CRUST_HIT_AT_REST);

    return (
        <div role="dialog" aria-modal="false" data-device-editor="" tabIndex={-1}>
            <CrustRoutingView
                patch={{ ...DEFAULT_CRUST_PATCH, ...patch }}
                setParam={setParam}
                sampleRate={48_000}
                hit={hit}
                onMoveHit={setHit}
            />
        </div>
    );
};

function renderRouting(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<SetParam>();
    const rendered = render(<Routing patch={patch} setParam={setParam} />);

    return {
        ...rendered,
        setParam,
        rerenderPatch: (nextPatch: Partial<CrustPatch>) =>
            rendered.rerender(<Routing patch={nextPatch} setParam={setParam} />),
    };
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

function styleScreen(): HTMLElement {
    return screen.getByRole('img', { name: /How each style lets go after the hit/u });
}

/** Punchy with 80% transient link, five bands, mid/side. */
const PUNCHY_BUS: Partial<CrustPatch> = {
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};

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

    it.each(['Transparent', 'Punchy', 'Loud'] as const)('names the %s style on a key', (name) => {
        renderRouting();

        expect(choice('Limiter style', name)).toHaveAccessibleName(name);
    });

    it('times each style with the algorithm it picks', () => {
        renderRouting(PUNCHY_BUS);

        expect(styleScreen()).toHaveAccessibleName(
            'How each style lets go after the hit: Transparent 314 ms, Punchy 56 ms, Loud 17 ms'
        );
    });

    it('redraws the style screen for the patch timing', () => {
        const { rerenderPatch } = renderRouting();
        expect(styleScreen()).not.toHaveAccessibleName(/over 1 s/u);

        rerenderPatch({ releaseAuto: false, release: 1_000 });

        expect(styleScreen()).toHaveAccessibleName(/Transparent over 1 s/u);
    });

    it('shows the splits the patch makes', () => {
        const { rerenderPatch } = renderRouting();
        expect(screen.getByRole('img', { name: 'One band from 20 Hz to 20 kHz' })).toBeInTheDocument();

        rerenderPatch({ multiBand: '3band', crossover1: 120, crossover2: 4_000 });

        expect(screen.getByRole('img', { name: '3 bands, split at 120 Hz and 4 kHz' })).toBeInTheDocument();
    });

    it('reads Bands, Style, Stereo and Dither in that order', () => {
        renderRouting();

        const headings = screen.getAllByRole('heading', { level: 2 });

        expect(headings.map((heading) => heading.textContent)).toEqual(['Bands', 'Style', 'Stereo', 'Dither']);
    });

    it('takes the keyboard through the controls in the order they read', () => {
        const { container } = renderRouting();

        const controls = Array.from(
            container.querySelectorAll('button, [role="slider"]'),
            (control) => control.getAttribute('aria-label') ?? control.textContent
        );

        expect(controls).toEqual([
            'Wideband',
            '3 bands',
            '5 bands',
            'Frequency of the hit',
            'Transparent',
            'Punchy',
            'Loud',
            'Stereo',
            'Mid/Side',
            'Place of the hit in the stereo field',
            '16-bit',
            '24-bit',
            '32-bit',
            'Off',
            'TPDF 16-bit',
            'TPDF 24-bit',
            'POW-R 1',
            'POW-R 2',
            'POW-R 3',
        ]);
    });

    it('leaves a key press on any of its controls to the device window', () => {
        const { container } = renderRouting();

        const controls = Array.from(container.querySelectorAll('button, [role="slider"]'));

        expect(controls).toHaveLength(19);
        for (const control of controls) {
            // What the shortcuts ask, so that Delete and Backspace here never reach the timeline's clips.
            expect(isDeviceEditorControlTarget(control), control.outerHTML).toBe(true);
        }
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
        expect(choice('Dither mode', 'Off')).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(choice('Dither mode', 'POW-R 2'));

        expect(setParam).toHaveBeenCalledExactlyOnceWith('dither', 'powr2');
    });

    it.each(['POW-R 1', 'POW-R 2', 'POW-R 3'])('says on the %s key that its noise is the TPDF noise', (name) => {
        renderRouting();

        expect(choice('Dither mode', name)).toHaveAttribute('title', 'The same noise as TPDF at the chosen bit depth');
    });

    it('says the pictures leave Saturation out only while Saturation is on', () => {
        const fact = 'These pictures leave Saturation out.';
        const { rerenderPatch } = renderRouting({ satEnabled: false });
        expect(screen.queryByRole('button', { name: 'About these pictures' })).not.toBeInTheDocument();
        expect(screen.queryByText(fact)).not.toBeInTheDocument();

        rerenderPatch({ satEnabled: true });

        expect(screen.getByRole('button', { name: 'About these pictures' })).toBeInTheDocument();
        expect(screen.getByText(fact)).toBeInTheDocument();
    });

    it('hands the focus to the device window when Saturation goes off under its note', () => {
        const { rerenderPatch } = renderRouting({ satEnabled: true });
        const note = screen.getByRole('button', { name: 'About these pictures' });
        act(() => {
            note.focus();
        });
        expect(note).toHaveFocus();

        rerenderPatch({ satEnabled: false });

        expect(screen.getByRole('dialog')).toHaveFocus();
    });

    it('moves the hit without writing to the device', () => {
        const { setParam } = renderRouting();
        const frequency = screen.getByRole('slider', { name: 'Frequency of the hit' });
        const place = screen.getByRole('slider', { name: 'Place of the hit in the stereo field' });
        expect(frequency).toHaveAttribute('aria-valuetext', '200 Hz');
        expect(place).toHaveAttribute('aria-valuetext', 'Center');

        fireEvent.keyDown(frequency, { key: 'PageUp' });
        fireEvent.keyDown(place, { key: 'End' });

        expect(frequency).toHaveAttribute('aria-valuetext', '400 Hz');
        expect(place).toHaveAttribute('aria-valuetext', '100% right');
        expect(setParam).not.toHaveBeenCalled();
    });

    it('prints every section name in an opaque foreground', () => {
        renderRouting({ dither: 'powr1' });

        for (const name of ['Style', 'Bands', 'Stereo', 'Dither']) {
            const heading = screen.getByRole('heading', { level: 2, name });
            expect(heading, name).toHaveClass('text-text-tertiary');
            expect(heading.className, name).not.toMatch(/text-text-tertiary\//u);
        }
    });

    it('keeps the focus on the bit depth key when its dither is turned off', () => {
        const { rerenderPatch } = renderRouting({ dither: 'powr2' });
        const key = screen.getByRole('button', { name: '32-bit' });
        key.focus();
        expect(key).toHaveFocus();

        rerenderPatch({ dither: 'off' });

        expect(screen.getByRole('button', { name: '32-bit' })).toBe(key);
        expect(key).toHaveFocus();
        expect(key).toHaveAttribute('aria-disabled', 'true');
    });
});
