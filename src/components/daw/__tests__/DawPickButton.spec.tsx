import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { DawPickButton } from '../DawPickButton';

const renderInMenu = () =>
    render(
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <DawPickButton>Sub bass</DawPickButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
                <DropdownMenuItem>Glass pad</DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );

const renderInPopover = (disabled = false) =>
    render(
        <Popover>
            <PopoverTrigger asChild>
                <DawPickButton disabled={disabled}>Sub bass</DawPickButton>
            </PopoverTrigger>
            <PopoverContent>Patch list</PopoverContent>
        </Popover>
    );

const trigger = (): HTMLElement => screen.getByRole('button', { name: 'Sub bass' });

describe('DawPickButton', () => {
    it('is a button that does not submit a form', () => {
        render(<DawPickButton>Sub bass</DawPickButton>);

        expect(trigger()).toHaveAttribute('type', 'button');
    });

    it('draws the recessed 28px field with its padding, corners and label size', () => {
        render(<DawPickButton>Sub bass</DawPickButton>);

        expect(trigger()).toHaveClass(
            'daw-recess',
            'hover:bg-accent',
            'h-7',
            'rounded-sm',
            'pl-2.5',
            'pr-1.5',
            'gap-1.5',
            'text-xs',
            'focus-visible:ring-1',
            'focus-visible:ring-ring',
            ...FORCED_EDGE_CLASS_NAME.split(' ')
        );
    });

    it('cuts a long value with an ellipsis on a line tall enough for descenders', () => {
        render(<DawPickButton>Sub bass</DawPickButton>);

        expect(screen.getByText('Sub bass')).toHaveClass('truncate', 'min-w-0', 'leading-[1.3]');
        // The value can only be cut if the button itself may shrink inside its parent.
        expect(trigger()).toHaveClass('min-w-0', 'max-w-full');
    });

    it('draws a quieter chevron that the reader does not hear', () => {
        render(<DawPickButton>Sub bass</DawPickButton>);
        const chevron = trigger().querySelector('svg');

        expect(chevron).toHaveAttribute('aria-hidden', 'true');
        expect(chevron).toHaveClass('lucide-chevron-down', 'size-4', 'text-choice-idle');
    });

    it('fills its parent only when the caller says so', () => {
        const { rerender } = render(<DawPickButton>Sub bass</DawPickButton>);
        expect(trigger()).not.toHaveClass('w-full');

        rerender(<DawPickButton className="w-full">Sub bass</DawPickButton>);
        expect(trigger()).toHaveClass('w-full');
    });

    it('passes its ref and button props to the button', () => {
        const ref = createRef<HTMLButtonElement>();
        const onClick = vi.fn();
        render(
            <DawPickButton ref={ref} onClick={onClick} data-testid="patch">
                Sub bass
            </DawPickButton>
        );

        fireEvent.click(screen.getByTestId('patch'));

        expect(ref.current).toBe(trigger());
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('opens a menu it is the trigger of by a pointer press', async () => {
        renderInMenu();
        const button = trigger();

        fireEvent.pointerDown(button, { button: 0, pointerId: 1 });

        expect(await screen.findByRole('menuitem', { name: 'Glass pad' })).toBeInTheDocument();
        expect(button).toHaveAttribute('aria-expanded', 'true');
        expect(button).toHaveClass('aria-expanded:bg-accent');
    });

    it('opens a menu it is the trigger of from the keyboard', async () => {
        renderInMenu();

        fireEvent.keyDown(trigger(), { key: 'Enter' });

        expect(await screen.findByRole('menuitem', { name: 'Glass pad' })).toBeInTheDocument();
    });

    it('opens a popover it is the trigger of by click', async () => {
        renderInPopover();

        fireEvent.click(trigger());

        expect(await screen.findByText('Patch list')).toBeInTheDocument();
        expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    });

    it('refuses a click and focus while disabled, and turns quiet by colour', () => {
        renderInPopover(true);
        const button = trigger();

        fireEvent.click(button);
        button.focus();

        expect(button).toBeDisabled();
        expect(button).not.toHaveFocus();
        expect(button).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('Patch list')).not.toBeInTheDocument();
        expect(button).toHaveClass('disabled:text-label-unavailable', 'forced-colors:disabled:text-[GrayText]');
        expect(button.querySelector('svg')).toHaveClass(
            'group-disabled/pick:text-label-unavailable',
            'forced-colors:group-disabled/pick:text-[GrayText]'
        );
        // The default size keeps its arrow and its padding while disabled.
        expect(button).not.toHaveClass('disabled:pr-1');
        expect(button.querySelector('svg')).not.toHaveClass('group-disabled/pick:hidden');
        expect(button.className).not.toMatch(/opacity-/u);
    });

    it('draws no inline label unless one is passed', () => {
        render(<DawPickButton>Sub bass</DawPickButton>);

        expect(trigger().querySelector('[data-slot="pick-label"]')).toBeNull();
        expect(screen.getByText('Sub bass')).not.toHaveClass('flex-1');
    });

    it('accepts an inline label on the slot size only', () => {
        render(
            <>
                {/* @ts-expect-error the default size has no inline label */}
                <DawPickButton inlineLabel="Model">Pro</DawPickButton>
                <DawPickButton size="slot">Pro</DawPickButton>
            </>
        );

        expect(screen.getAllByRole('button')).toHaveLength(2);
    });
});

const renderSlot = (disabled = false) => {
    render(
        <DawPickButton size="slot" inlineLabel="Model" disabled={disabled}>
            Pro
        </DawPickButton>
    );
    // With no stylesheet the two words are inline, so the name may join them.
    const button = screen.getByRole('button', { name: /^Model ?Pro$/ });
    return { button, label: screen.getByText('Model'), value: screen.getByText('Pro') };
};

describe('DawPickButton at the slot size', () => {
    it('draws the 26px field of a slot with its arrow 6px in from the edge', () => {
        const { button } = renderSlot();

        expect(button).toHaveClass('daw-recess', 'h-[26px]', 'rounded-sm', 'pl-[9px]', 'pr-1.5', 'gap-0', 'text-xs');
        for (const otherClass of ['h-7', 'pl-2.5', 'pr-2', 'gap-1.5']) {
            expect(button).not.toHaveClass(otherClass);
        }
        expect(button.querySelector('svg')).toHaveClass('size-2.5');
    });

    it('drops the arrow while disabled, which leaves its room to the value', () => {
        const { button } = renderSlot(true);

        expect(button).toHaveClass('disabled:pr-1', 'pl-[9px]');
        expect(button.querySelector('svg')).toHaveClass('group-disabled/pick:hidden');
    });

    it('places the value first on one clipped line, so a label that does not fit whole beside it wraps away', () => {
        const { label, value } = renderSlot();
        const line = value.parentElement;

        expect(line).toHaveClass(
            'flex',
            'h-4',
            'min-w-0',
            'flex-1',
            'flex-row-reverse',
            'flex-wrap',
            'justify-end',
            'overflow-hidden'
        );
        expect(label.nextElementSibling).toBe(value);
        expect(label).toHaveClass('shrink-0', 'pr-[6px]', 'leading-4', 'text-text-secondary');
        expect(label).not.toHaveClass('truncate');
        expect(value).toHaveClass('order-first', 'min-w-0', 'truncate', 'text-left', 'leading-4');
    });

    it('greys the label with the value while disabled, without opacity', () => {
        const { button, label } = renderSlot(true);

        expect(button).toBeDisabled();
        expect(button).toHaveClass('disabled:text-label-unavailable', 'forced-colors:disabled:text-[GrayText]');
        expect(label).toHaveClass(
            'group-disabled/pick:text-label-unavailable',
            'forced-colors:group-disabled/pick:text-[GrayText]'
        );
        expect(button.outerHTML).not.toMatch(/opacity-/u);
    });
});
