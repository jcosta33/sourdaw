import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuCheckboxItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuShortcut,
    DropdownMenuSub,
    DropdownMenuSubTrigger,
} from '../dropdown-menu';

describe('DropdownMenu', () => {
    it('writes a row at rest in the secondary colour and in the primary one while it is acted on', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem>Plain</DropdownMenuItem>
                    <DropdownMenuCheckboxItem>Unchecked</DropdownMenuCheckboxItem>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="two">Unchosen</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSub>
                        <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
                    </DropdownMenuSub>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const rows = [
            await screen.findByRole('menuitem', { name: 'Plain' }),
            screen.getByRole('menuitemcheckbox', { name: 'Unchecked' }),
            screen.getByRole('menuitemradio', { name: 'Unchosen' }),
            screen.getByRole('menuitem', { name: 'More' }),
        ];

        for (const row of rows) {
            expect(row).toHaveClass(
                'text-text-secondary',
                'focus:text-text-primary',
                'hover:text-text-primary',
                'data-[state=open]:text-text-primary'
            );
            expect(row).not.toHaveClass('text-text-primary');
        }
    });

    it('writes a chosen row in the primary colour', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuCheckboxItem checked>Checked</DropdownMenuCheckboxItem>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="one">Chosen</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const rows = [
            await screen.findByRole('menuitemcheckbox', { name: 'Checked' }),
            screen.getByRole('menuitemradio', { name: 'Chosen' }),
        ];

        for (const row of rows) {
            expect(row).toHaveClass('text-text-primary');
            expect(row).not.toHaveClass('text-text-secondary');
        }
    });

    it('keeps the unavailable colour on a disabled row and sub-trigger', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem disabled>Locked</DropdownMenuItem>
                    <DropdownMenuCheckboxItem disabled>Unchecked</DropdownMenuCheckboxItem>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="two" disabled>
                            Unchosen
                        </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSub>
                        <DropdownMenuSubTrigger disabled>More</DropdownMenuSubTrigger>
                    </DropdownMenuSub>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const rows = [
            await screen.findByRole('menuitem', { name: 'Locked' }),
            screen.getByRole('menuitemcheckbox', { name: 'Unchecked' }),
            screen.getByRole('menuitemradio', { name: 'Unchosen' }),
            screen.getByRole('menuitem', { name: 'More' }),
        ];

        for (const row of rows) {
            expect(row).toHaveAttribute('data-disabled');
            expect(row).toHaveClass('data-[disabled]:text-label-unavailable');
        }
    });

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
        expect(item).toHaveClass(
            'forced-colors:data-[disabled]:text-[GrayText]',
            'forced-colors:data-[disabled]:[&_*]:text-[GrayText]'
        );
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

    it('draws the tick of a checked item with no lit colour', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuCheckboxItem checked>Chosen</DropdownMenuCheckboxItem>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const item = await screen.findByRole('menuitemcheckbox', { name: 'Chosen' });

        expect(item.querySelector('svg')).toBeInTheDocument();
        expect(item).not.toHaveClass('text-lit');
        expect(item.querySelector('.text-lit')).toBeNull();
    });

    it('quiets the name of a disabled checkbox whether it is ticked or not, and keeps the tick', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuCheckboxItem checked disabled>
                        Chosen
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem disabled>Locked</DropdownMenuCheckboxItem>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const chosen = await screen.findByRole('menuitemcheckbox', { name: 'Chosen' });
        const locked = screen.getByRole('menuitemcheckbox', { name: 'Locked' });
        expect(chosen).toHaveAttribute('aria-checked', 'true');
        expect(chosen.querySelector('svg')).toBeInTheDocument();
        expect(locked).toHaveAttribute('aria-checked', 'false');
        for (const item of [chosen, locked]) {
            expect(item).toHaveClass(
                'data-[disabled]:text-label-unavailable',
                'forced-colors:data-[disabled]:text-[GrayText]',
                'forced-colors:data-[disabled]:[&_*]:text-[GrayText]'
            );
            expect(item).not.toHaveClass('daw-quiet-chosen', 'data-[disabled]:text-(--quiet-label)');
            expect(item.className).not.toMatch(/opacity-(?!100)/u);
        }
    });

    it('quiets the shortcut of a disabled item, checkbox and radio with its name', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem disabled>
                        Clear<DropdownMenuShortcut>⌥S</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuCheckboxItem checked disabled>
                        Ticked<DropdownMenuShortcut>⌘T</DropdownMenuShortcut>
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="two" disabled>
                            Other<DropdownMenuShortcut>⌘O</DropdownMenuShortcut>
                        </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        );
        await screen.findByRole('menuitem', { name: /Clear/ });

        for (const keys of ['⌥S', '⌘T', '⌘O']) {
            const shortcut = screen.getByText(keys);
            expect(shortcut).toHaveClass('in-data-[disabled]:text-label-unavailable');
            expect(shortcut.closest('[data-disabled]')).toHaveAttribute('role', expect.stringMatching(/^menuitem/u));
        }
    });

    it('quiets a disabled sub trigger and its chevron', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuSub>
                        <DropdownMenuSubTrigger disabled>Recall</DropdownMenuSubTrigger>
                    </DropdownMenuSub>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const trigger = await screen.findByRole('menuitem', { name: 'Recall' });

        expect(trigger).toHaveAttribute('data-disabled');
        expect(trigger).toHaveClass(
            'data-[disabled]:text-label-unavailable',
            'forced-colors:data-[disabled]:text-[GrayText]',
            'forced-colors:data-[disabled]:[&_*]:text-[GrayText]'
        );
        expect(trigger.querySelector('svg')).toHaveClass('in-data-[disabled]:text-label-unavailable');
        expect(trigger).toHaveClass('data-[disabled]:pointer-events-none');
        expect(trigger.className).not.toMatch(/opacity-(?!100)/u);
    });

    it('keeps a chosen disabled radio at its value colour, and an unchosen one unavailable', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="one" disabled>
                            Chosen
                        </DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="two" disabled>
                            Locked
                        </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        );

        const chosen = await screen.findByRole('menuitemradio', { name: 'Chosen' });
        const locked = screen.getByRole('menuitemradio', { name: 'Locked' });
        expect(chosen).toHaveClass('daw-quiet-chosen', 'data-[disabled]:text-(--quiet-label)');
        expect(chosen).not.toHaveClass('data-[disabled]:text-label-unavailable');
        expect(chosen.className).not.toMatch(/opacity-(?!100)/u);
        expect(locked).toHaveClass('data-[disabled]:text-label-unavailable');
        expect(locked).not.toHaveClass('daw-quiet-chosen', 'data-[disabled]:text-(--quiet-label)');
        expect(locked.className).not.toMatch(/opacity-(?!100)/u);
    });

    it('keeps a chosen disabled radio in the text colour under forced colours', async () => {
        render(
            <DropdownMenu open>
                <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuRadioGroup value="one">
                        <DropdownMenuRadioItem value="one" disabled>
                            <span>Chosen</span>
                        </DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="two" disabled>
                            <span>Locked</span>
                        </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        );
        // A stylesheet rule outside every layer outranks the menu entry's GrayText utilities.
        const repainted = stylesheetRules().filter(
            (rule) =>
                rule.conditional.includes('@media (forced-colors: active)') &&
                !rule.selector.includes('::') &&
                rule.declarations.some(({ property, value }) => property === 'color' && value === 'CanvasText')
        );
        const isRepainted = (element: Element): boolean => repainted.some((rule) => element.matches(rule.selector));

        const chosen = await screen.findByRole('menuitemradio', { name: 'Chosen' });
        const locked = screen.getByRole('menuitemradio', { name: 'Locked' });

        expect(isRepainted(chosen)).toBe(true);
        expect(isRepainted(screen.getByText('Chosen'))).toBe(true);
        expect(isRepainted(locked)).toBe(false);
        expect(isRepainted(screen.getByText('Locked'))).toBe(false);
    });
});
