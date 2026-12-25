import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawSwatchRow } from '../DawSwatchRow';

const COLORS = [
    { value: '#112233', label: 'Navy' },
    { value: '#eeddcc', label: 'Cream' },
] as const;

describe('DawSwatchRow', () => {
    it('presses only the chosen chip and marks it with a tick', () => {
        render(<DawSwatchRow colors={COLORS} value="#eeddcc" onChange={vi.fn()} />);

        const navy = screen.getByRole('button', { name: 'Navy' });
        const cream = screen.getByRole('button', { name: 'Cream' });
        expect(navy).toHaveAttribute('aria-pressed', 'false');
        expect(cream).toHaveAttribute('aria-pressed', 'true');
        expect(navy.querySelector('svg')).toBeNull();
        expect(cream.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    });

    it("paints the tick with the contrast colour worked out from the chip's own colour", () => {
        render(<DawSwatchRow colors={COLORS} value="#eeddcc" onChange={vi.fn()} />);

        const cream = screen.getByRole('button', { name: 'Cream' });

        // jsdom writes the hex chip colour back as `rgb()` and puts the factor of the product first.
        expect(cream.style.color).toBe('lab(from rgb(238, 221, 204) calc(1000 * (49.4 - l)) 0 0)');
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

        expect(chip.style.backgroundColor).toBe('var(--color-muted)');
        expect(chip.style.color).toBe('lab(from var(--color-muted) calc((49.4 - l) * 1000) 0 0)');
        expect(chip).toHaveAttribute('aria-pressed', 'true');
        expect(onChange).toHaveBeenCalledExactlyOnceWith('');
    });

    // Chips are 16px with 4px between them. The press area reaches 3px past the padding box, which lies inside
    // the chip's 1px line, so it is 20px across and meets its neighbour's without overlapping it.
    it('presses over 20px while the chip is drawn at 16px', () => {
        render(<DawSwatchRow colors={COLORS} value={undefined} onChange={vi.fn()} />);

        for (const chip of screen.getAllByRole('button')) {
            expect(chip).toHaveClass('size-4', 'border', 'relative', 'after:absolute', 'after:-inset-[3px]');
            expect(chip.parentElement).toHaveClass('gap-1');
        }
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
