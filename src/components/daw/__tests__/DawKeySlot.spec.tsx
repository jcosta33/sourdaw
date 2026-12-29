import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { DawKeySlot } from '../DawKeySlot';

const LINE_TOKENS = KEY_GROUP_LINE_CLASS_NAME.split(' ');

describe('DawKeySlot', () => {
    it('adds no role of its own and passes the one it is given through', () => {
        const { container } = render(<DawKeySlot>Keys</DawKeySlot>);
        expect(container.firstChild).not.toHaveAttribute('role');

        render(
            <DawKeySlot role="group" aria-label="Theme">
                Keys
            </DawKeySlot>
        );
        expect(screen.getByRole('group', { name: 'Theme' })).toBeInTheDocument();
    });

    it('draws one line round its keys and holds them at 24px inside it, with no tray', () => {
        render(
            <DawKeySlot role="group" aria-label="Theme">
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Theme' });
        expect(slot).toHaveClass(...KEY_GROUP_LINE_CLASS_NAME.split(' '), '*:h-6', '*:data-[size=icon-sm]:w-6');
        const tray = Array.from(slot.classList).filter((name) => /^(?:daw-|bg-|shadow)/u.test(name));
        expect(tray).toEqual([]);
    });

    it('draws nothing of its own round tabs or a list, and leaves their keys their own size', () => {
        render(
            <DawKeySlot role="group" aria-label="Tabs" outlined={false}>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Tabs' });
        const painting = Array.from(slot.classList).filter((name) =>
            /^(?:daw-|bg-|p[xytrbl]?-|border|rounded|shadow|\*:)/u.test(name)
        );
        expect(painting).toEqual([]);
        expect(slot).not.toHaveAttribute('outlined');
    });

    it('lets a fitted slot wrap its keys with the same gap between lines, and no other', () => {
        render(
            <>
                <DawKeySlot role="group" aria-label="Fitted">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Full" fullWidth>
                    Keys
                </DawKeySlot>
            </>
        );

        expect(screen.getByRole('group', { name: 'Fitted' })).toHaveClass('inline-flex', 'flex-wrap', 'gap-0.5');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('flex-wrap');
    });

    it('makes a fitted slot only as wide as its keys, up to the room it has', () => {
        render(
            <>
                <DawKeySlot role="group" aria-label="Fitted">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Full" fullWidth>
                    Keys
                </DawKeySlot>
            </>
        );

        expect(screen.getByRole('group', { name: 'Fitted' })).toHaveClass('w-fit', 'max-w-full');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('w-fit');
        expect(screen.getByRole('group', { name: 'Full' })).not.toHaveClass('max-w-full');
    });

    it('gives its keys equal columns at full width without handing fullWidth to the DOM', () => {
        render(
            <DawKeySlot role="group" aria-label="Wide" fullWidth>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Wide' });
        expect(slot).toHaveClass('grid', 'w-full', 'auto-cols-fr', 'grid-flow-col');
        expect(slot).not.toHaveAttribute('fullwidth');
    });

    it('draws the group line round panel keys and lets them grow from their own widths across the parent', () => {
        render(
            <DawKeySlot role="group" aria-label="Panel" size="panel">
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Panel' });
        expect(slot).toHaveClass('flex', 'flex-wrap', 'gap-0.5', '*:flex-auto', ...LINE_TOKENS);
        expect(slot).not.toHaveClass('w-fit');
        expect(slot).not.toHaveClass('inline-flex');
        expect(slot).not.toHaveAttribute('size');
    });

    it.each([
        { layout: 'grown', props: { size: 'panel' } as const },
        { layout: 'equal', props: { size: 'panel', fullWidth: true } as const },
        { layout: 'column', props: { size: 'panel', columns: { most: 4, minWidth: 56 } } as const },
    ])('puts one line round the whole $layout group, 1px clear of its keys on every side', ({ props }) => {
        render(
            <DawKeySlot role="group" aria-label="Edges" {...props}>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Edges' });
        expect(slot).toHaveClass(...LINE_TOKENS);
        // Nothing else pads, fills or shades the group.
        expect(Array.from(slot.classList).filter((name) => /^(?:daw-|bg-|shadow|p[xytrbl]-)/u.test(name))).toEqual([]);
    });

    it('draws no line round a packed row of categories, whose end keys meet its edges', () => {
        render(
            <DawKeySlot role="group" aria-label="Edges" size="panel" keepKeyWidths>
                Keys
            </DawKeySlot>
        );

        const lined = Array.from(screen.getByRole('group', { name: 'Edges' }).classList).filter((name) =>
            /^(?:\*:rounded|rounded|border|p[xlr]?-)/u.test(name)
        );
        expect(lined).toEqual([]);
    });

    it('packs keys at their own widths, wrapping, with the side padding of a list row', () => {
        render(
            <DawKeySlot role="group" aria-label="Categories" size="panel" keepKeyWidths>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Categories' });
        expect(slot).toHaveClass('flex', 'flex-wrap', 'gap-0.5', 'py-0.5', '*:px-2');
        expect(slot).not.toHaveClass('*:flex-auto');
        expect(slot).not.toHaveClass('justify-center');
        expect(slot).not.toHaveClass('grid');
        expect(slot).not.toHaveAttribute('keepkeywidths');
        expect(slot).not.toHaveAttribute('style');
    });

    it('keeps key widths only at the panel size, and never with another layout', () => {
        render(
            <>
                {/* @ts-expect-error keeping key widths comes with the panel size */}
                <DawKeySlot keepKeyWidths>a</DawKeySlot>
                {/* @ts-expect-error full width stretches the keys */}
                <DawKeySlot size="panel" fullWidth keepKeyWidths>
                    b
                </DawKeySlot>
                {/* @ts-expect-error columns set the key widths */}
                <DawKeySlot size="panel" keepKeyWidths columns={{ most: 4, minWidth: 56 }}>
                    c
                </DawKeySlot>
            </>
        );

        expect(screen.getByText('c')).toBeInTheDocument();
    });

    it('keeps the equal columns of a full-width panel slot inside the same rim', () => {
        render(
            <DawKeySlot role="group" aria-label="Equal" size="panel" fullWidth>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Equal' });
        expect(slot).toHaveClass('grid', 'w-full', 'auto-cols-fr', 'grid-flow-col', 'gap-0.5', ...LINE_TOKENS);
        expect(slot).not.toHaveClass('*:flex-auto');
    });

    it.each([
        {
            most: 4,
            minWidth: 56,
            // A quarter of the width, less its share of three 2px gaps (1.5px) and 0.02px held back.
            template: 'repeat(auto-fill, minmax(max(min(56px, 100%), 25% - 1.52px), 1fr))',
        },
        {
            most: 8,
            minWidth: 34,
            // An eighth, less its share of seven gaps (1.75px) and the same 0.02px.
            template: 'repeat(auto-fill, minmax(max(min(34px, 100%), 12.5% - 1.77px), 1fr))',
        },
    ])('lays panel keys in at most $most equal columns of at least $minWidth px', ({ most, minWidth, template }) => {
        render(
            <DawKeySlot role="group" aria-label="Columns" size="panel" columns={{ most, minWidth }}>
                Keys
            </DawKeySlot>
        );

        const slot = screen.getByRole('group', { name: 'Columns' });
        expect(slot.style.gridTemplateColumns).toBe(template);
        expect(slot).toHaveClass('grid', 'w-full', 'gap-0.5', ...LINE_TOKENS);
        expect(slot).not.toHaveClass('flex-wrap');
        expect(slot).not.toHaveClass('*:flex-auto');
        expect(slot).not.toHaveClass('grid-flow-col');
        expect(slot).not.toHaveAttribute('columns');
    });

    it('keeps every column when a browser rounds the column width up to its own unit', () => {
        render(
            <DawKeySlot role="group" aria-label="Columns" size="panel" columns={{ most: 8, minWidth: 34 }}>
                Keys
            </DawKeySlot>
        );
        const template = screen.getByRole('group', { name: 'Columns' }).style.gridTemplateColumns;
        const less = Number(/12\.5% - ([\d.]+)px\)/u.exec(template)?.[1]);
        // A model of the layout, as jsdom has none: the column width is stored in whole units, rounded up at
        // worst, and `auto-fill` then fits as many as go into the width with their 2px gaps.
        const columnsAt = (width: number, unit: number, taken: number): number => {
            const column = Math.ceil((width / 8 - taken) / unit) * unit;
            return Math.floor((width + 2) / (column + 2));
        };
        const widths = Array.from({ length: 2000 }, (_, index) => 300 + index / 2);
        const counts = (taken: number): Set<number> =>
            new Set(widths.flatMap((width) => [columnsAt(width, 1 / 64, taken), columnsAt(width, 1 / 60, taken)]));

        // The gaps' share alone loses the eighth column at some widths.
        expect(counts(1.75)).toEqual(new Set([7, 8]));
        expect(counts(less)).toEqual(new Set([8]));
    });

    it('lays keys out as before without the columns option', () => {
        render(
            <>
                <DawKeySlot role="group" aria-label="Fitted">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Panel" size="panel">
                    Keys
                </DawKeySlot>
                <DawKeySlot role="group" aria-label="Equal" size="panel" fullWidth>
                    Keys
                </DawKeySlot>
            </>
        );

        for (const name of ['Fitted', 'Panel', 'Equal']) {
            expect(screen.getByRole('group', { name })).not.toHaveAttribute('style');
        }
        expect(screen.getByRole('group', { name: 'Fitted' })).not.toHaveClass('grid');
        expect(screen.getByRole('group', { name: 'Panel' })).not.toHaveClass('grid');
    });

    it('takes columns only at the panel size and never with full width', () => {
        const columns = { most: 4, minWidth: 56 };
        render(
            <>
                {/* @ts-expect-error columns come with the panel size */}
                <DawKeySlot columns={columns}>a</DawKeySlot>
                {/* @ts-expect-error full width and columns are two different layouts */}
                <DawKeySlot size="panel" fullWidth columns={columns}>
                    b
                </DawKeySlot>
            </>
        );

        expect(screen.getByText('b')).toBeInTheDocument();
    });

    it('does not accept styling', () => {
        const styled = { className: 'p-4' };
        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DawKeySlot className="p-4">a</DawKeySlot>
                {/* @ts-expect-error style is not a styling door on this component */}
                <DawKeySlot style={{ padding: 4 }}>b</DawKeySlot>
                {/* @ts-expect-error a spread cannot carry styling in either */}
                <DawKeySlot {...styled}>c</DawKeySlot>
            </>
        );

        expect(screen.getByText('b')).toBeInTheDocument();
    });
});
