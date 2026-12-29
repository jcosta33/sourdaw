import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DawContextMenuSurface } from '../DawContextMenuSurface';

const MenuFocusHarness = (): ReactElement => {
    const [menuOpen, setMenuOpen] = useState(false);

    return (
        <>
            <button onClick={() => setMenuOpen(true)} type="button">
                Open menu
            </button>
            {menuOpen ? (
                <DawContextMenuSurface backdrop onClose={() => setMenuOpen(false)} role="menu" x={10} y={20}>
                    <span>Item</span>
                </DawContextMenuSurface>
            ) : null}
        </>
    );
};

describe('DawContextMenuSurface', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('receives focus when it opens so keydowns originate inside the gated menu surface', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <span>Item</span>
            </DawContextMenuSurface>
        );

        expect(screen.getByRole('menu')).toHaveFocus();
    });

    it('draws the menu panel with the shared menu shape', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu).toHaveClass('rounded-[5px]', 'p-1');
        expect(menu).not.toHaveClass('rounded-lg');
        expect(menu).not.toHaveClass('py-1');
    });

    it('draws a keyboard focus ring on the menu surface', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu).toHaveFocus();
        expect(menu).toHaveClass(
            'focus-visible:outline-1',
            'focus-visible:-outline-offset-1',
            'focus-visible:outline-ring'
        );
        expect(menu).not.toHaveClass('outline-none');
    });

    it('leaves the focused entry its own outline, so keyboard focus stays visible', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Item
                </button>
            </DawContextMenuSurface>
        );

        expect(screen.getByRole('menuitem').className).not.toMatch(/outline-none|outline-hidden/);
    });

    it('returns focus to the previously focused element when the menu closes', () => {
        render(<MenuFocusHarness />);

        const opener = screen.getByRole('button', { name: 'Open menu' });
        opener.focus();
        fireEvent.click(opener);

        expect(screen.getByRole('menu')).toHaveFocus();

        fireEvent.click(screen.getByRole('button', { name: 'Close context menu' }));

        expect(opener).toHaveFocus();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('closes the menu when focus leaves the surface', () => {
        const handle_close = vi.fn();

        render(
            <DawContextMenuSurface onClose={handle_close} role="menu" x={10} y={20}>
                <button type="button">Item</button>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        menu.focus();
        fireEvent.focusOut(menu, { relatedTarget: document.createElement('button') });

        expect(handle_close).toHaveBeenCalledOnce();
    });

    it('stays open when focus moves within the surface to one of its items', () => {
        const handle_close = vi.fn();

        render(
            <DawContextMenuSurface onClose={handle_close} role="menu" x={10} y={20}>
                <button type="button">Item</button>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        menu.focus();
        fireEvent.focusOut(menu, { relatedTarget: screen.getByRole('button', { name: 'Item' }) });

        expect(handle_close).not.toHaveBeenCalled();
    });

    it('should render children without portal', () => {
        const { container } = render(
            <DawContextMenuSurface x={10} y={20} portal={false}>
                <span>Item</span>
            </DawContextMenuSurface>
        );
        const item = screen.getByText('Item');

        expect(item).toBeInTheDocument();
        expect(container).toContainElement(item);
    });

    it('should render children through a portal by default', () => {
        const { container } = render(
            <DawContextMenuSurface x={10} y={20}>
                <span>Portal item</span>
            </DawContextMenuSurface>
        );
        const portal_item = screen.getByText('Portal item');

        expect(portal_item).toBeInTheDocument();
        expect(container).not.toContainElement(portal_item);
        expect(document.body).toContainElement(portal_item);
    });

    it('should call onClose when the backdrop button is clicked', () => {
        const handle_close = vi.fn();

        render(
            <DawContextMenuSurface backdrop onClose={handle_close} x={10} y={20}>
                <span>Menu item</span>
            </DawContextMenuSurface>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Close context menu' }));

        expect(handle_close).toHaveBeenCalledOnce();
    });

    it('keeps a tall context menu scrollable inside the remaining viewport height', () => {
        render(
            <DawContextMenuSurface x={10} y={20} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu.style.maxHeight).toBe('calc(-28px + 100vh)');
        expect(menu.style.overflowY).toBe('auto');
    });

    it.each([
        {
            name: 'below a near-top pointer',
            y: 20,
            top: '20px',
            bottom: '',
            maxHeight: 'calc(-28px + 100vh)',
        },
        {
            name: 'above a mid-viewport pointer',
            y: 200,
            top: '',
            bottom: '160px',
            maxHeight: 'calc(-168px + 100vh)',
        },
        {
            name: 'above a near-bottom pointer',
            y: 340,
            top: '',
            bottom: '20px',
            maxHeight: 'calc(-28px + 100vh)',
        },
    ])('keeps an oversized default menu attached $name', ({ y, top, bottom, maxHeight }) => {
        vi.stubGlobal('innerHeight', 360);

        render(
            <DawContextMenuSurface x={10} y={y} yClampOffset={400} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu.style.top).toBe(top);
        expect(menu.style.bottom).toBe(bottom);
        expect(menu.style.maxHeight).toBe(maxHeight);
        expect(menu.style.overflowY).toBe('auto');
    });

    it('keeps explicit up anchoring when the space below is larger', () => {
        vi.stubGlobal('innerHeight', 360);

        render(
            <DawContextMenuSurface x={10} y={20} anchorY="up" yClampOffset={400} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu.style.top).toBe('');
        expect(menu.style.bottom).toBe('340px');
        expect(menu.style.maxHeight).toBe('calc(-348px + 100vh)');
        expect(menu.style.overflowY).toBe('auto');
    });

    it('uses available space for auto anchoring when the estimated height cannot fit', () => {
        vi.stubGlobal('innerHeight', 360);

        render(
            <DawContextMenuSurface x={10} y={200} anchorY="auto" yClampOffset={400} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu.style.top).toBe('');
        expect(menu.style.bottom).toBe('160px');
        expect(menu.style.maxHeight).toBe('calc(-168px + 100vh)');
    });

    it('clamps horizontal menu placement inside both viewport edges', () => {
        vi.stubGlobal('innerWidth', 300);

        const view = render(
            <DawContextMenuSurface x={-20} y={20} xClampOffset={200} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );
        expect(screen.getByRole('menu').style.left).toBe('8px');

        view.rerender(
            <DawContextMenuSurface x={280} y={20} xClampOffset={200} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );
        expect(screen.getByRole('menu').style.left).toBe('100px');

        vi.stubGlobal('innerWidth', 150);
        view.rerender(
            <DawContextMenuSurface x={100} y={20} xClampOffset={200} portal={false} role="menu">
                <span>Item</span>
            </DawContextMenuSurface>
        );
        expect(screen.getByRole('menu').style.left).toBe('8px');
    });
});
