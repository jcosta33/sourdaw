import { useState, type ReactElement } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawSegmentGroup } from '../DawSegmentGroup';

type Take = 'original' | 'denoised' | 'difference';

const OPTIONS: readonly { value: Take; label: string; disabled?: boolean }[] = [
    { value: 'original', label: 'Original' },
    { value: 'denoised', label: 'Denoised', disabled: true },
    { value: 'difference', label: 'Difference' },
];

function Harness({ onChange }: { onChange: (value: Take) => void }): ReactElement {
    const [value, setValue] = useState<Take>('original');
    return (
        <DawSegmentGroup
            label="Listen to"
            options={OPTIONS}
            value={value}
            onChange={(next) => {
                setValue(next);
                onChange(next);
            }}
        />
    );
}

const radio = (name: string): HTMLElement => screen.getByRole('radio', { name });

// The group itself takes Tab in and hands the focus to a part, so the parts hold at most one stop between them.
const partTabStops = (): Element[] =>
    screen.getAllByRole('radio').filter((element) => element.getAttribute('tabindex') === '0');

describe('DawSegmentGroup', () => {
    it('names the group and its parts and checks only the chosen part', () => {
        render(<Harness onChange={vi.fn()} />);

        expect(screen.getByRole('radiogroup', { name: 'Listen to' })).toBeInTheDocument();
        expect(screen.getAllByRole('radio').map((part) => part.textContent)).toEqual([
            'Original',
            'Denoised',
            'Difference',
        ]);
        expect(radio('Original')).toBeChecked();
        expect(radio('Denoised')).not.toBeChecked();
        expect(radio('Difference')).not.toBeChecked();
        expect(radio('Denoised')).toBeDisabled();
    });

    it('chooses a clicked part and ignores a disabled one', () => {
        const onChange = vi.fn();
        render(<Harness onChange={onChange} />);

        fireEvent.click(radio('Denoised'));
        expect(onChange).not.toHaveBeenCalled();

        fireEvent.click(radio('Difference'));
        expect(onChange).toHaveBeenCalledExactlyOnceWith('difference');
        expect(radio('Difference')).toBeChecked();
    });

    it('is one tab stop, which lands on the chosen part', async () => {
        render(<Harness onChange={vi.fn()} />);
        expect(partTabStops()).toEqual([]);

        fireEvent.focus(screen.getByRole('radiogroup'));

        await waitFor(() => expect(radio('Original')).toHaveFocus());
        expect(partTabStops()).toEqual([radio('Original')]);

        // Shift+Tab leaves the group in one step: the group stops taking the focus back.
        fireEvent.keyDown(radio('Original'), { key: 'Tab', shiftKey: true });
        expect(screen.getByRole('radiogroup')).toHaveAttribute('tabindex', '-1');
    });

    it.each(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'])(
        'moves to and chooses the next usable part with %s, and claims the key',
        async (key) => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);
            radio('Original').focus();

            const unclaimed = fireEvent.keyDown(radio('Original'), { key });

            // A claimed key is one the app's global shortcuts leave alone.
            expect(unclaimed).toBe(false);
            await waitFor(() => expect(radio('Difference')).toHaveFocus());
            expect(radio('Difference')).toBeChecked();
            expect(onChange).toHaveBeenCalledExactlyOnceWith('difference');
            expect(partTabStops()).toEqual([radio('Difference')]);
        }
    );

    it('leaves a modified arrow to the app', () => {
        render(<Harness onChange={vi.fn()} />);
        radio('Original').focus();

        expect(fireEvent.keyDown(radio('Original'), { key: 'ArrowRight', metaKey: true })).toBe(true);
    });

    it('draws the group 26px high', () => {
        render(<Harness onChange={vi.fn()} />);

        expect(screen.getByRole('radiogroup')).toHaveClass('h-[26px]');
    });

    it('does not accept styling', () => {
        const props = { label: 'Listen to', options: OPTIONS, value: 'original', onChange: vi.fn() } as const;

        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DawSegmentGroup<Take> {...props} className="p-4" />
                {/* @ts-expect-error style is not a styling door on this component */}
                <DawSegmentGroup<Take> {...props} style={{ padding: 4 }} />
            </>
        );

        expect(screen.getAllByRole('radiogroup')).toHaveLength(2);
    });
});
