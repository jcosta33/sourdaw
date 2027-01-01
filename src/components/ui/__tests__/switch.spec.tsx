import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { fireEvent, render, screen } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, expect, it, vi } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';

import { Switch } from '../switch';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

/** The switch, drawn, and the cap inside it. */
function drawn(checked: boolean): { track: HTMLElement; cap: Element | null } {
    render(<Switch checked={checked} onCheckedChange={vi.fn()} aria-label="Snap" />);
    const track = screen.getByRole('switch', { name: 'Snap' });
    return { track, cap: track.firstElementChild };
}

describe('Switch', () => {
    it.each([true, false])('is a switch that reads checked=%s', (checked) => {
        render(<Switch checked={checked} onCheckedChange={vi.fn()} aria-label="Snap" />);

        expect(screen.getByRole('switch', { name: 'Snap' })).toHaveAttribute('aria-checked', String(checked));
    });

    it.each([true, false])('reports the opposite value when clicked while checked=%s', (checked) => {
        const onCheckedChange = vi.fn();
        render(<Switch checked={checked} onCheckedChange={onCheckedChange} aria-label="Snap" />);

        fireEvent.click(screen.getByRole('switch', { name: 'Snap' }));

        expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(!checked);
    });

    it('reports nothing while disabled', () => {
        const onCheckedChange = vi.fn();
        render(<Switch checked={false} onCheckedChange={onCheckedChange} aria-label="Snap" disabled />);

        fireEvent.click(screen.getByRole('switch', { name: 'Snap' }));

        expect(onCheckedChange).not.toHaveBeenCalled();
    });

    it('keeps its look when a caller spreads an absent className', () => {
        render(<Switch checked={false} onCheckedChange={vi.fn()} aria-label="Snap" className={undefined} />);

        expect(screen.getByRole('switch', { name: 'Snap' })).toHaveClass(
            'relative',
            'h-5',
            'w-9',
            'rounded-full',
            'daw-recess',
            'bg-switch-floor'
        );
    });

    it('takes its accessible name from the label the caller points it at', () => {
        render(
            <>
                <span id="snap-label">Snap to grid</span>
                <Switch checked={false} onCheckedChange={vi.fn()} aria-labelledby="snap-label" />
            </>
        );

        expect(screen.getByRole('switch', { name: 'Snap to grid' })).toBeInstanceOf(HTMLButtonElement);
    });

    it('slides the cap off the bulb when on, and draws no bulb when off', () => {
        const on = drawn(true);

        expect(on.track).toHaveClass('before:daw-bulb', 'before:left-[7px]', 'before:top-2', 'before:size-1');
        expect(on.cap).toHaveClass('daw-cap', 'top-0.5', 'left-0.5', 'size-4', 'translate-x-4');
    });

    it('leaves the cap over the bulb when off', () => {
        const off = drawn(false);

        expect(off.track).not.toHaveClass('before:daw-bulb');
        expect(off.cap).toHaveClass('absolute', 'top-0.5', 'left-0.5');
        expect(off.cap?.getAttribute('class')).not.toMatch(/(?:^|\s)-?translate-/u);
    });

    it.each([true, false])('keeps its full strength while it cannot be used, checked=%s', (checked) => {
        render(<Switch checked={checked} onCheckedChange={vi.fn()} aria-label="Snap" disabled />);
        const track = screen.getByRole('switch', { name: 'Snap' });

        expect(track).toHaveClass('disabled:opacity-100');
        expect(track).not.toHaveClass('disabled:opacity-50');
    });

    it('keeps the bulb lit, and on apart from off, while it cannot be used', () => {
        render(
            <>
                <Switch checked onCheckedChange={vi.fn()} aria-label="Snap" disabled />
                <Switch checked={false} onCheckedChange={vi.fn()} aria-label="Loop" disabled />
            </>
        );
        const onTrack = screen.getByRole('switch', { name: 'Snap' });
        const offTrack = screen.getByRole('switch', { name: 'Loop' });

        expect(onTrack).toHaveClass('before:daw-bulb');
        expect(onTrack.firstElementChild).toHaveClass('translate-x-4');
        expect(offTrack).not.toHaveClass('before:daw-bulb');
        expect(offTrack.firstElementChild).not.toHaveClass('translate-x-4');
    });

    // The cap draws its shadow itself, so the class that lifts it off has to come later in the built stylesheet.
    it('lays the cap flat while the switch cannot be used', () => {
        expect(drawn(true).cap).toHaveClass('daw-cap', 'in-disabled:shadow-none');

        const css = compiler.build(['daw-cap', 'in-disabled:shadow-none']);
        const lift = css.indexOf('.in-disabled\\:shadow-none');
        expect(css.indexOf('.daw-cap')).toBeGreaterThan(-1);
        expect(lift).toBeGreaterThan(css.indexOf('.daw-cap'));
        expect(css).toMatch(/:where\(:disabled\) \.in-disabled\\:shadow-none \{\s*--tw-shadow: 0 0 #0000;/u);
    });

    it('takes the system grey for its line and the cap under forced colours while it cannot be used', () => {
        const { track, cap } = drawn(true);

        expect(track).toHaveClass('disabled:forced-colors:after:border-[GrayText]');
        expect(cap).toHaveClass(
            'in-disabled:forced-colors:border-[GrayText]',
            'in-disabled:forced-colors:after:bg-[GrayText]'
        );
    });

    it('jumps the cap to its place under reduced motion', () => {
        expect(drawn(false).cap).toHaveClass('transition-transform', 'motion-reduce:transition-none');
    });

    it('outlines the track and the cap in forced colours, with the line drawn as a fill', () => {
        const { track, cap } = drawn(true);

        expect(track).toHaveClass('forced-colors:after:border', 'forced-colors:after:border-[CanvasText]');
        expect(cap).toHaveClass(
            'forced-colors:bg-[Canvas]',
            'forced-colors:after:bg-[CanvasText]',
            'forced-colors:after:w-px'
        );
    });
});
