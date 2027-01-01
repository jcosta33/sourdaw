import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
    type CrustDither,
    type CrustPatch,
    DEFAULT_CRUST_PATCH,
    effectiveCrustOutputBitDepth,
    impliedCrustDitherBitDepth,
} from '../../../models/CrustPatch';
import { CRUST_HIT_AT_REST } from '../../helpers/crustHitMoves';
import { CrustRoutingView } from '../CrustRoutingView';

function renderDitherRows(
    patch: Partial<CrustPatch>,
    setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>()
) {
    const view = (shown: Partial<CrustPatch>) => (
        <CrustRoutingView
            setParam={setParam}
            patch={{ ...DEFAULT_CRUST_PATCH, ...shown }}
            sampleRate={48_000}
            hit={CRUST_HIT_AT_REST}
            onMoveHit={vi.fn()}
        />
    );
    const rendered = render(view(patch));

    return {
        ...rendered,
        setParam,
        rerenderPatch: (nextPatch: Partial<CrustPatch>) => rendered.rerender(view(nextPatch)),
    };
}

function describedReason(control: HTMLElement): HTMLElement | null {
    return document.getElementById(control.getAttribute('aria-describedby') ?? '');
}

describe('Crust Routing view dither word length', () => {
    it('keeps the bit-depth keys in place, locked with the reason, when dither is off', () => {
        const { setParam } = renderDitherRows({ dither: 'off', outputBitDepth: 24 });

        const group = screen.getByRole('group', { name: 'Output bit depth' });

        expect(within(group).getByRole('button', { name: '24-bit' })).toHaveAttribute('aria-pressed', 'true');
        for (const chip of within(group).getAllByRole('button')) {
            expect(chip).toHaveAttribute('aria-disabled', 'true');
            expect(chip).not.toBeDisabled();
            expect(describedReason(chip)).toHaveTextContent('Choose a dither first.');
            fireEvent.click(chip);
        }
        expect(setParam).not.toHaveBeenCalled();
        expect(screen.queryByText(/Fixed at/)).not.toBeInTheDocument();
    });

    it.each(['off', 'tpdf16', 'powr1'] as const)('prints a quiet Bit depth label beside the keys for %s', (dither) => {
        renderDitherRows({ dither });

        const label = screen.getByText('Bit depth');

        expect(label).toBeVisible();
        expect(label).toHaveClass('text-xs', 'text-text-tertiary', 'whitespace-nowrap');
        expect(label.parentElement).toContainElement(screen.getByRole('group', { name: 'Output bit depth' }));
    });

    it('locks output bit depth to 16-bit for tpdf16 even when stored outputBitDepth is 24', () => {
        const { setParam } = renderDitherRows({ dither: 'tpdf16', outputBitDepth: 24 });

        const group = screen.getByRole('group', { name: 'Output bit depth' });
        const expectedNote = 'Fixed at 16-bit by TPDF 16-bit.';

        const chip16 = within(group).getByRole('button', { name: '16-bit' });
        const chip24 = within(group).getByRole('button', { name: '24-bit' });
        const chip32 = within(group).getByRole('button', { name: '32-bit' });

        expect(chip16).toHaveAttribute('aria-pressed', 'true');
        expect(chip24).toHaveAttribute('aria-pressed', 'false');
        expect(chip32).toHaveAttribute('aria-pressed', 'false');

        for (const chip of [chip16, chip24, chip32]) {
            expect(chip).toHaveAttribute('aria-disabled', 'true');
            expect(chip).not.toBeDisabled();
            expect(describedReason(chip)).toHaveTextContent(expectedNote);
            fireEvent.click(chip);
        }
        expect(setParam).not.toHaveBeenCalled();
    });

    it.each([16, 32] as const)(
        'locks output bit depth to 24-bit for tpdf24 when stored outputBitDepth is %i',
        (storedDepth) => {
            const { setParam } = renderDitherRows({ dither: 'tpdf24', outputBitDepth: storedDepth });

            const group = screen.getByRole('group', { name: 'Output bit depth' });
            const expectedNote = 'Fixed at 24-bit by TPDF 24-bit.';

            const chip16 = within(group).getByRole('button', { name: '16-bit' });
            const chip24 = within(group).getByRole('button', { name: '24-bit' });
            const chip32 = within(group).getByRole('button', { name: '32-bit' });

            expect(chip16).toHaveAttribute('aria-pressed', 'false');
            expect(chip24).toHaveAttribute('aria-pressed', 'true');
            expect(chip32).toHaveAttribute('aria-pressed', 'false');

            for (const chip of [chip16, chip24, chip32]) {
                expect(chip).toHaveAttribute('aria-disabled', 'true');
                expect(chip).not.toBeDisabled();
                expect(describedReason(chip)).toHaveTextContent(expectedNote);
                fireEvent.click(chip);
            }
            expect(setParam).not.toHaveBeenCalled();
        }
    );

    it.each(['powr1', 'powr2', 'powr3'] as const)(
        'keeps output bit-depth chips interactive and matches stored depth for %s',
        (dither) => {
            const { setParam } = renderDitherRows({ dither, outputBitDepth: 24 });

            const group = screen.getByRole('group', { name: 'Output bit depth' });
            expect(screen.queryByText(/Fixed at/)).not.toBeInTheDocument();

            const chip16 = within(group).getByRole('button', { name: '16-bit' });
            const chip24 = within(group).getByRole('button', { name: '24-bit' });
            const chip32 = within(group).getByRole('button', { name: '32-bit' });

            expect(chip16).toHaveAttribute('aria-pressed', 'false');
            expect(chip24).toHaveAttribute('aria-pressed', 'true');
            expect(chip32).toHaveAttribute('aria-pressed', 'false');

            for (const chip of [chip16, chip24, chip32]) {
                expect(chip).not.toHaveAttribute('aria-disabled');
                expect(chip).not.toHaveAttribute('aria-describedby');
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
        const { rerenderPatch } = renderDitherRows({ dither: 'powr2', outputBitDepth: 32 });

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
