import { useState, type AriaAttributes, type ReactElement } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AudioLines } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DawSegmentGroup } from '../DawSegmentGroup';

vi.unmock('#/components/ui/tooltip');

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

type GlyphProps = { className?: string; 'aria-hidden'?: AriaAttributes['aria-hidden'] };

const Glyph = ({ className, 'aria-hidden': hidden }: GlyphProps) => (
    <svg className={className} aria-hidden={hidden}>
        <title>Glyph</title>
    </svg>
);

const REASON = 'Select an audio clip first.';

const REFUSED_OPTIONS = [
    { value: 'original', label: 'Original', icon: Glyph, disabledReason: 'Never shown while usable.' },
    { value: 'denoised', label: 'Denoised', icon: AudioLines, disabled: true, disabledReason: REASON },
    { value: 'difference', label: 'Difference' },
] as const;

const renderRefused = ({ value, fit }: { value: Take; fit?: 'share' | 'content' }) => {
    const onChange = vi.fn();
    render(
        <TooltipProvider delayDuration={0}>
            <DawSegmentGroup label="Listen to" options={REFUSED_OPTIONS} value={value} onChange={onChange} fit={fit} />
        </TooltipProvider>
    );
    return onChange;
};

describe('DawSegmentGroup icons', () => {
    it('draws a small icon before the label and keeps it out of the name', () => {
        renderRefused({ value: 'original' });

        const part = screen.getByRole('radio', { name: 'Original' });
        const icon = part.querySelector('svg');

        expect(icon).toHaveAttribute('aria-hidden', 'true');
        expect(icon).toHaveClass('size-3', 'shrink-0');
        expect(icon?.nextElementSibling).toHaveTextContent('Original');
        expect(icon?.nextElementSibling).toHaveClass('truncate');
        expect(part).toHaveClass('items-center', 'justify-center', 'gap-[5px]');
    });

    it('leaves a part without an icon as a bare label', () => {
        renderRefused({ value: 'original' });

        const part = screen.getByRole('radio', { name: 'Difference' });

        expect(part.children).toHaveLength(0);
        expect(part).not.toHaveClass('gap-[5px]');
    });
});

describe('DawSegmentGroup fit', () => {
    it('gives the parts equal columns by default, explained parts included', () => {
        renderRefused({ value: 'original' });

        const group = screen.getByRole('radiogroup');

        expect(group).toHaveClass('grid', 'grid-flow-col', 'auto-cols-[minmax(0,1fr)]');
        expect(group).not.toHaveClass('flex', 'w-fit');
        expect(radio('Original')).toHaveClass('px-1');
        expect(radio('Original')).not.toHaveClass('flex-initial');
        expect(radio('Denoised').parentElement).not.toHaveClass('flex-initial');
        expect(radio('Denoised').parentElement?.parentElement).toBe(group);
    });

    it('makes each part as wide as its label and the group no wider than its parts', () => {
        renderRefused({ value: 'original', fit: 'content' });

        expect(screen.getByRole('radiogroup')).toHaveClass('flex', 'w-fit');
        expect(screen.getByRole('radiogroup')).not.toHaveClass('grid');
        expect(radio('Difference')).toHaveClass('flex-initial', 'px-[10px]');
        expect(radio('Denoised')).toHaveClass('px-[10px]');
        expect(radio('Denoised').parentElement).toHaveClass('flex-initial');
    });
});

describe('DawSegmentGroup unavailable parts', () => {
    it('is skipped by the arrows and refuses a press when it carries a reason', async () => {
        const onChange = renderRefused({ value: 'original' });

        fireEvent.click(radio('Denoised'));
        expect(onChange).not.toHaveBeenCalled();

        radio('Original').focus();
        fireEvent.keyDown(radio('Original'), { key: 'ArrowRight' });

        await waitFor(() => expect(radio('Difference')).toHaveFocus());
        expect(onChange).toHaveBeenCalledExactlyOnceWith('difference');
    });

    it('is announced as unavailable, with the reason as its description only while it is unavailable', () => {
        renderRefused({ value: 'original' });

        expect(radio('Denoised')).toBeDisabled();
        expect(radio('Denoised')).toHaveAccessibleDescription(REASON);
        expect(radio('Original')).not.toHaveAccessibleDescription();
    });

    it('shows the reason as a tooltip under the pointer', async () => {
        renderRefused({ value: 'original' });
        const wrapper = radio('Denoised').parentElement;
        if (!(wrapper instanceof HTMLSpanElement)) {
            throw new TypeError('The unavailable part has no wrapper');
        }

        // The disabled button lets the pointer through to the wrapper around it.
        expect(radio('Denoised')).toHaveClass('pointer-events-none');
        fireEvent.pointerMove(wrapper, { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    it('is grey, also under forced colours, and does not react to hover', () => {
        renderRefused({ value: 'original' });

        expect(radio('Denoised')).toHaveClass('text-label-unavailable', 'forced-colors:text-[GrayText]');
        expect(radio('Denoised').className).not.toMatch(/hover:/u);
        expect(radio('Difference').className).toMatch(/hover:/u);
    });

    it('keeps the bright label and the fill while it is the chosen one', () => {
        renderRefused({ value: 'denoised' });

        expect(radio('Denoised')).toBeChecked();
        expect(radio('Denoised')).toBeDisabled();
        expect(radio('Denoised')).toHaveClass('text-choice', 'bg-choice-fill');
        expect(radio('Denoised')).not.toHaveClass('text-label-unavailable');
        expect(radio('Denoised')).not.toHaveClass('forced-colors:text-[GrayText]');
    });
});
