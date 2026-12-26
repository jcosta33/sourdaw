import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
    type CrustDither,
    type CrustPatch,
    DEFAULT_CRUST_PATCH,
    effectiveCrustOutputBitDepth,
    impliedCrustDitherBitDepth,
} from '../../../models/CrustPatch';
import { CrustControlZone } from '../CrustControlZone';

function selectSection(name: string): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Crust section' }), { target: { value: name } });
}

function renderDitherZone(
    patch: Partial<CrustPatch>,
    setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>()
) {
    const props = {
        setParam,
        lufsIntegrated: -14.2,
        lufsShortTerm: -13.6,
        lufsMomentary: -12.1,
        lra: 4.5,
        truepeakMax: -0.8,
        grDb: -2.3,
    };
    const rendered = render(<CrustControlZone {...props} patch={{ ...DEFAULT_CRUST_PATCH, ...patch }} />);
    selectSection('Dither');
    return {
        ...rendered,
        setParam,
        rerenderPatch: (nextPatch: Partial<CrustPatch>) =>
            rendered.rerender(<CrustControlZone {...props} patch={{ ...DEFAULT_CRUST_PATCH, ...nextPatch }} />),
    };
}

describe('CrustControlZone dither word length', () => {
    it('hides output bit-depth chips and fixed-depth note when dither is off', () => {
        renderDitherZone({ dither: 'off', outputBitDepth: 24 });

        expect(screen.queryByRole('group', { name: 'Output bit depth' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '16-bit' })).not.toBeInTheDocument();
        expect(screen.queryByText(/Fixed at/)).not.toBeInTheDocument();
    });

    it('locks output bit depth to 16-bit for tpdf16 even when stored outputBitDepth is 24', () => {
        const { setParam } = renderDitherZone({ dither: 'tpdf16', outputBitDepth: 24 });

        const group = screen.getByRole('group', { name: 'Output bit depth' });
        const expectedNote = 'Fixed at 16-bit by TPDF 16-bit.';
        const describedById = group.getAttribute('aria-describedby');
        expect(describedById).toBeTruthy();
        const note = document.getElementById(describedById ?? '');
        expect(note).toHaveTextContent(expectedNote);
        expect(note).toHaveClass('text-muted-foreground');

        const chip16 = within(group).getByRole('button', { name: '16-bit' });
        const chip24 = within(group).getByRole('button', { name: '24-bit' });
        const chip32 = within(group).getByRole('button', { name: '32-bit' });

        expect(chip16).toHaveAttribute('aria-pressed', 'true');
        expect(chip24).toHaveAttribute('aria-pressed', 'false');
        expect(chip32).toHaveAttribute('aria-pressed', 'false');

        for (const chip of [chip16, chip24, chip32]) {
            expect(chip).toHaveAttribute('aria-disabled', 'true');
            expect(chip).not.toBeDisabled();
            expect(chip).toHaveAttribute('title', expectedNote);
            fireEvent.click(chip);
        }
        expect(setParam).not.toHaveBeenCalled();
    });

    it.each([16, 32] as const)(
        'locks output bit depth to 24-bit for tpdf24 when stored outputBitDepth is %i',
        (storedDepth) => {
            const { setParam } = renderDitherZone({ dither: 'tpdf24', outputBitDepth: storedDepth });

            const group = screen.getByRole('group', { name: 'Output bit depth' });
            const expectedNote = 'Fixed at 24-bit by TPDF 24-bit.';
            const describedById = group.getAttribute('aria-describedby');
            expect(describedById).toBeTruthy();
            const note = document.getElementById(describedById ?? '');
            expect(note).toHaveTextContent(expectedNote);
            expect(note).toHaveClass('text-muted-foreground');

            const chip16 = within(group).getByRole('button', { name: '16-bit' });
            const chip24 = within(group).getByRole('button', { name: '24-bit' });
            const chip32 = within(group).getByRole('button', { name: '32-bit' });

            expect(chip16).toHaveAttribute('aria-pressed', 'false');
            expect(chip24).toHaveAttribute('aria-pressed', 'true');
            expect(chip32).toHaveAttribute('aria-pressed', 'false');

            for (const chip of [chip16, chip24, chip32]) {
                expect(chip).toHaveAttribute('aria-disabled', 'true');
                expect(chip).not.toBeDisabled();
                expect(chip).toHaveAttribute('title', expectedNote);
                fireEvent.click(chip);
            }
            expect(setParam).not.toHaveBeenCalled();
        }
    );

    it.each(['powr1', 'powr2', 'powr3'] as const)(
        'keeps output bit-depth chips interactive and matches stored depth for %s',
        (dither) => {
            const { setParam } = renderDitherZone({ dither, outputBitDepth: 24 });

            const group = screen.getByRole('group', { name: 'Output bit depth' });
            expect(group).not.toHaveAttribute('aria-describedby');
            expect(screen.queryByText(/Fixed at/)).not.toBeInTheDocument();

            const chip16 = within(group).getByRole('button', { name: '16-bit' });
            const chip24 = within(group).getByRole('button', { name: '24-bit' });
            const chip32 = within(group).getByRole('button', { name: '32-bit' });

            expect(chip16).toHaveAttribute('aria-pressed', 'false');
            expect(chip24).toHaveAttribute('aria-pressed', 'true');
            expect(chip32).toHaveAttribute('aria-pressed', 'false');

            for (const chip of [chip16, chip24, chip32]) {
                expect(chip).not.toHaveAttribute('aria-disabled');
            }

            fireEvent.click(chip16);
            fireEvent.click(chip24);
            fireEvent.click(chip32);

            expect(setParam).toHaveBeenNthCalledWith(1, 'outputBitDepth', 16);
            expect(setParam).toHaveBeenNthCalledWith(2, 'outputBitDepth', 24);
            expect(setParam).toHaveBeenNthCalledWith(3, 'outputBitDepth', 32);
        }
    );

    it('restores the preserved stored outputBitDepth when switching powr2 → tpdf16 → powr2', () => {
        const { rerenderPatch } = renderDitherZone({ dither: 'powr2', outputBitDepth: 32 });

        expect(screen.getByRole('button', { name: '32-bit' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: '32-bit' })).not.toHaveAttribute('aria-disabled');

        rerenderPatch({ dither: 'tpdf16', outputBitDepth: 32 });
        expect(screen.getByRole('button', { name: '16-bit' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: '16-bit' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: '32-bit' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: '32-bit' })).toHaveAttribute('aria-disabled', 'true');

        rerenderPatch({ dither: 'powr2', outputBitDepth: 32 });
        expect(screen.getByRole('button', { name: '32-bit' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: '32-bit' })).not.toHaveAttribute('aria-disabled');
        expect(screen.queryByText(/Fixed at/)).not.toBeInTheDocument();
    });
});

describe('Crust dither word-length helpers', () => {
    const expectedImplied: ReadonlyArray<readonly [CrustDither, 16 | 24 | null]> = [
        ['off', null],
        ['tpdf16', 16],
        ['tpdf24', 24],
        ['powr1', null],
        ['powr2', null],
        ['powr3', null],
    ];

    it.each(expectedImplied)('impliedCrustDitherBitDepth(%s) returns %s', (dither, expected) => {
        expect(impliedCrustDitherBitDepth(dither)).toBe(expected);
    });

    it.each(
        expectedImplied.flatMap(([dither, implied]) =>
            ([16, 24, 32] as const).map((storedDepth) => [dither, storedDepth, implied ?? storedDepth] as const)
        )
    )('effectiveCrustOutputBitDepth(%s, %i) returns %i', (dither, storedDepth, expected) => {
        expect(effectiveCrustOutputBitDepth(dither, storedDepth)).toBe(expected);
    });
});
