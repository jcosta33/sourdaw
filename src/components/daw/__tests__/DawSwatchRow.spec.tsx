import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { liftSignalColor } from '#/utils/UI/signalInk';

import { DawSwatchRow } from '../DawSwatchRow';

const COLORS = [
    { value: '#112233', label: 'Navy' },
    { value: '#eeddcc', label: 'Cream' },
] as const;

const WITH_DEFAULT = [{ value: '', label: 'Default', paint: 'var(--color-muted)' }, ...COLORS] as const;

const FILL_CLASS = 'bg-[color:color-mix(in_oklab,var(--signal)_85%,var(--color-timeline-section-line))]';

const RING_SHADOW = 'shadow-[inset_0_0_0_1.5px_var(--color-text-primary),inset_0_0_0_4px_var(--surface-base)]';

/** The shadows a chip draws in its own pressed state, with the `aria-pressed` variants resolved. */
const shadowsInForce = (chip: HTMLElement): string[] => {
    const holds = chip.getAttribute('aria-pressed') === 'true' ? 'aria-pressed:' : 'not-aria-pressed:';
    return chip.className
        .split(' ')
        .filter((name) => name.startsWith(`${holds}shadow-`))
        .map((name) => name.slice(holds.length));
};

describe('DawSwatchRow', () => {
    it('presses only the chosen chip', () => {
        render(<DawSwatchRow colors={COLORS} value="#eeddcc" onChange={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'Navy' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Cream' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('carries a mark for the chosen chip that forced colours keep', () => {
        render(<DawSwatchRow colors={COLORS} value="#eeddcc" onChange={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'Cream' })).toHaveClass(
            'forced-colors:outline-solid',
            'forced-colors:aria-pressed:before:absolute',
            'forced-colors:aria-pressed:before:outline-solid',
            'forced-colors:aria-pressed:before:outline-2',
            'forced-colors:aria-pressed:before:outline-[Highlight]'
        );
    });

    it('presses nothing when no chip holds the value', () => {
        render(<DawSwatchRow colors={COLORS} value={undefined} onChange={vi.fn()} />);

        for (const chip of screen.getAllByRole('button')) {
            expect(chip).toHaveAttribute('aria-pressed', 'false');
        }
    });

    it('reports the clicked colour and lets the click travel on', () => {
        const onChange = vi.fn();
        const onContainerClick = vi.fn();
        render(
            <div onClick={onContainerClick}>
                <DawSwatchRow colors={COLORS} value="#112233" onChange={onChange} />
            </div>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Cream' }));

        expect(onChange).toHaveBeenCalledExactlyOnceWith('#eeddcc');
        expect(onContainerClick).toHaveBeenCalledOnce();
    });

    it('paints a chip with its paint colour and still reports its value', () => {
        const onChange = vi.fn();
        render(
            <DawSwatchRow
                colors={[{ value: '', label: 'Default', paint: 'var(--color-muted)' }]}
                value=""
                onChange={onChange}
            />
        );
        const chip = screen.getByRole('button', { name: 'Default' });

        fireEvent.click(chip);

        expect(chip.style.getPropertyValue('--signal')).toBe('var(--color-muted)');
        expect(chip).toHaveAttribute('aria-pressed', 'true');
        expect(onChange).toHaveBeenCalledExactlyOnceWith('');
    });

    // Chips are 18px with 4px between them. The press area reaches 2px past each side, so it is 22px across and
    // meets its neighbour's without overlapping it.
    it('presses over 22px while the chip is drawn at 18px', () => {
        render(<DawSwatchRow colors={COLORS} value={undefined} onChange={vi.fn()} />);

        for (const chip of screen.getAllByRole('button')) {
            expect(chip).toHaveClass('size-[18px]', 'relative', 'after:absolute', 'after:-inset-0.5');
            expect(chip.parentElement).toHaveClass('flex-wrap', 'gap-1');
        }
    });

    it('spreads the chips over the full width on one line when asked', () => {
        render(<DawSwatchRow colors={COLORS} value={undefined} onChange={vi.fn()} spread />);

        const row = screen.getByRole('button', { name: 'Navy' }).parentElement;
        expect(row).toHaveClass('justify-between', 'gap-1');
        expect(row).not.toHaveClass('flex-wrap');
    });

    it('draws no line on an unchosen chip, and the ring on the chosen one', () => {
        const { rerender } = render(<DawSwatchRow colors={WITH_DEFAULT} value="#112233" onChange={vi.fn()} />);
        const chip = (name: string): HTMLElement => screen.getByRole('button', { name });

        expect(shadowsInForce(chip('Default'))).toEqual([]);
        expect(shadowsInForce(chip('Cream'))).toEqual([]);
        expect(shadowsInForce(chip('Navy'))).toEqual([RING_SHADOW]);

        rerender(<DawSwatchRow colors={WITH_DEFAULT} value="" onChange={vi.fn()} />);

        expect(shadowsInForce(chip('Default'))).toEqual([RING_SHADOW]);
        expect(shadowsInForce(chip('Navy'))).toEqual([]);
    });

    it('fills a chip with its lifted colour, taken toward the section line', () => {
        render(<DawSwatchRow colors={COLORS} value={undefined} onChange={vi.fn()} />);
        const chip = screen.getByRole('button', { name: 'Navy' });

        expect(chip).toHaveClass(FILL_CLASS);
        expect(chip.style.getPropertyValue('--signal')).toBe(liftSignalColor('#112233'));
    });

    it('does not accept styling', () => {
        const props = { colors: COLORS, value: undefined, onChange: vi.fn() };

        // @ts-expect-error className is not a styling door on this component
        render(<DawSwatchRow {...props} className="p-4" />);
        // @ts-expect-error style is not a styling door on this component
        render(<DawSwatchRow {...props} style={{ padding: 4 }} />);

        expect(screen.getAllByRole('button')).toHaveLength(4);
    });
});
