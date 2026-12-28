import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
} from '../dropdown-menu';

describe('DropdownMenu', () => {
    it('should open and invoke item select', async () => {
        const onSelect = vi.fn();
        render(
            <DropdownMenu>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuLabel>Section</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={onSelect}>First</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Open menu' }), { pointerId: 1 });
        await waitFor(() => {
            expect(screen.getByRole('menuitem', { name: 'First' })).toBeInTheDocument();
        });
        fireEvent.click(screen.getByRole('menuitem', { name: 'First' }));
        expect(onSelect).toHaveBeenCalled();
    });

    it('draws the panel, entries and separators with the shared menu shape', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuLabel>Section</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem>First</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const item = await screen.findByRole('menuitem', { name: 'First' });
        expect(item.parentElement).toHaveClass('rounded-[5px]', 'p-1');
        expect(item).toHaveClass('min-h-[26px]', 'rounded-[3px]', 'pl-[26px]', 'pr-2');
        expect(item).not.toHaveClass('py-1.5');
        expect(screen.getByRole('separator')).toHaveClass('-mx-1', 'my-[5px]', 'h-px', 'bg-border-soft');
        expect(screen.getByRole('separator')).not.toHaveClass('my-1');
    });

    it('turns a disabled item quiet by its label colour, never by opacity', async () => {
        render(
            <DropdownMenu>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem disabled>Locked</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Open menu' }), { pointerId: 1 });
        const item = await screen.findByRole('menuitem', { name: 'Locked' });
        expect(item).toHaveClass('data-[disabled]:text-label-unavailable');
        expect(item.className).not.toMatch(/opacity-(?!100)/u);
    });

    it('marks the radio dot as filled, so it keeps its own stroke', async () => {
        render(
            <DropdownMenu>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="one">One</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        fireEvent.pointerDown(screen.getByRole('button', { name: 'Open menu' }), { pointerId: 1 });
        const item = await screen.findByRole('menuitemradio', { name: 'One' });

        expect(item.querySelector('svg')).toHaveClass('icon-dot');
    });
});
