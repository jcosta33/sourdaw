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
        expect(button.className).not.toMatch(/opacity-/u);
    });
});
