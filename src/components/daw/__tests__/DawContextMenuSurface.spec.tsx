import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DawContextMenuSurface } from '../DawContextMenuSurface';
import { DawMenuButton } from '../DawMenuParts';

const MenuFocusHarness = (): ReactElement => {
    const [menuOpen, setMenuOpen] = useState(false);

    return (
        <>
            <button onClick={() => setMenuOpen(true)} type="button">
                Open menu
            </button>
            {menuOpen ? (
                <DawContextMenuSurface backdrop onClose={() => setMenuOpen(false)} role="menu" x={10} y={20}>
                    <button role="menuitem" type="button">
                        Item
                    </button>
                </DawContextMenuSurface>
            ) : null}
        </>
    );
};

describe('DawContextMenuSurface', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('focuses the surface itself when the menu has no entries', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <span>Item</span>
            </DawContextMenuSurface>
        );

        expect(screen.getByRole('menu')).toHaveFocus();
    });

    it('focuses the first enabled entry when the menu opens', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button aria-disabled="true" type="button">
                    Unavailable
                </button>
                <button disabled type="button">
                    Disabled
                </button>
                <button type="button">First enabled</button>
                <button role="menuitem" type="button">
                    Role entry
                </button>
            </DawContextMenuSurface>
        );

        expect(screen.getByRole('button', { name: 'First enabled' })).toHaveFocus();
    });

    it('moves through menu roles and native links with wrapping arrow keys', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    First
                </button>
                <button aria-checked="false" role="menuitemcheckbox" type="button">
                    Toggle
                </button>
                <button disabled type="button">
                    Disabled
                </button>
                <button aria-checked="false" role="menuitemradio" type="button">
                    Choice
                </button>
                <a href="#native-link">Native link</a>
                <button aria-disabled="true" type="button">
                    Unavailable
                </button>
            </DawContextMenuSurface>
        );

        const first = screen.getByRole('menuitem', { name: 'First' });
        const toggle = screen.getByRole('menuitemcheckbox', { name: 'Toggle' });
        const choice = screen.getByRole('menuitemradio', { name: 'Choice' });
        const link = screen.getByRole('link', { name: 'Native link' });

        first.focus();

        fireEvent.keyDown(first, { key: 'ArrowDown' });
        expect(toggle).toHaveFocus();
        fireEvent.keyDown(toggle, { key: 'ArrowDown' });
        expect(choice).toHaveFocus();
        fireEvent.keyDown(choice, { key: 'ArrowDown' });
        expect(link).toHaveFocus();
        fireEvent.keyDown(link, { key: 'ArrowDown' });
        expect(first).toHaveFocus();

        fireEvent.keyDown(first, { key: 'ArrowUp' });
        expect(link).toHaveFocus();
        fireEvent.keyDown(link, { key: 'ArrowUp' });
        expect(choice).toHaveFocus();
    });

    it('moves to the first and last enabled entries with Home and End', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button disabled type="button">
                    Disabled first
                </button>
                <button role="menuitem" type="button">
                    First
                </button>
                <button role="menuitem" type="button">
                    Middle
                </button>
                <button aria-disabled="true" type="button">
                    Unavailable last
                </button>
                <button role="menuitem" type="button">
                    Last
                </button>
                <button disabled type="button">
                    Disabled last
                </button>
            </DawContextMenuSurface>
        );

        const first = screen.getByRole('menuitem', { name: 'First' });
        const middle = screen.getByRole('menuitem', { name: 'Middle' });
        const last = screen.getByRole('menuitem', { name: 'Last' });

        middle.focus();
        fireEvent.keyDown(middle, { key: 'Home' });
        expect(first).toHaveFocus();

        fireEvent.keyDown(first, { key: 'End' });
        expect(last).toHaveFocus();
    });

    const renderThreeEntries = (): HTMLElement => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    First
                </button>
                <button role="menuitem" type="button">
                    Middle
                </button>
                <button role="menuitem" type="button">
                    Last
                </button>
            </DawContextMenuSurface>
        );

        const middle = screen.getByRole('menuitem', { name: 'Middle' });
        middle.focus();
        return middle;
    };

    const navigationKeys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
    const chords = navigationKeys.flatMap((key) =>
        ['metaKey', 'ctrlKey', 'altKey'].map((modifier) => ({ key, modifier }))
    );

    it.each(chords)('leaves $key with $modifier to the app and the browser', ({ key, modifier }) => {
        const middle = renderThreeEntries();
        const onWindowKeyDown = vi.fn();
        window.addEventListener('keydown', onWindowKeyDown);

        const notPrevented = fireEvent.keyDown(middle, { key, [modifier]: true });
        window.removeEventListener('keydown', onWindowKeyDown);

        expect(notPrevented).toBe(true);
        expect(onWindowKeyDown).toHaveBeenCalledOnce();
        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(middle).toHaveFocus();
    });

    it.each([
        { key: 'ArrowUp', shiftKey: false, target: 'First' },
        { key: 'ArrowDown', shiftKey: false, target: 'Last' },
        { key: 'Home', shiftKey: false, target: 'First' },
        { key: 'End', shiftKey: false, target: 'Last' },
        { key: 'ArrowUp', shiftKey: true, target: 'First' },
        { key: 'ArrowDown', shiftKey: true, target: 'Last' },
        { key: 'Home', shiftKey: true, target: 'First' },
        { key: 'End', shiftKey: true, target: 'Last' },
    ])('moves the focus with $key (Shift held: $shiftKey) and keeps the key', ({ key, shiftKey, target }) => {
        const middle = renderThreeEntries();

        expect(fireEvent.keyDown(middle, { key, shiftKey })).toBe(false);
        expect(screen.getByRole('menuitem', { name: target })).toHaveFocus();
    });

    it('moves to the next matching enabled entry on typeahead', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button disabled role="menuitem" type="button">
                    Beta
                </button>
                <button role="menuitem" type="button">
                    Bravo
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const bravo = screen.getByRole('menuitem', { name: 'Bravo' });

        alpha.focus();
        fireEvent.keyDown(alpha, { key: 'b' });
        expect(bravo).toHaveFocus();
    });

    it('cycles through entries that share a letter on repeated typeahead', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Apple
                </button>
                <button role="menuitem" type="button">
                    Apex
                </button>
                <button role="menuitem" type="button">
                    Bravo
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const apple = screen.getByRole('menuitem', { name: 'Apple' });
        const apex = screen.getByRole('menuitem', { name: 'Apex' });

        alpha.focus();
        fireEvent.keyDown(alpha, { key: 'a' });
        expect(apple).toHaveFocus();
        fireEvent.keyDown(apple, { key: 'a' });
        expect(apex).toHaveFocus();
        fireEvent.keyDown(apex, { key: 'a' });
        expect(alpha).toHaveFocus();
    });

    it('matches a multi-character typeahead prefix', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Beta
                </button>
                <button role="menuitem" type="button">
                    Blue
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const beta = screen.getByRole('menuitem', { name: 'Beta' });
        const blue = screen.getByRole('menuitem', { name: 'Blue' });

        alpha.focus();
        fireEvent.keyDown(alpha, { key: 'b' });
        expect(beta).toHaveFocus();
        fireEvent.keyDown(beta, { key: 'l' });
        expect(blue).toHaveFocus();
    });

    it('wraps to the next matching entry on typeahead', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Apple
                </button>
                <button role="menuitem" type="button">
                    Bravo
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const apple = screen.getByRole('menuitem', { name: 'Apple' });

        apple.focus();
        fireEvent.keyDown(apple, { key: 'a' });

        expect(alpha).toHaveFocus();
    });

    it('ignores aria-hidden glyphs in entry labels during typeahead', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    <span aria-hidden="true">Z</span>Alpha
                </button>
                <button role="menuitem" type="button">
                    Beta
                </button>
            </DawContextMenuSurface>
        );

        const beta = screen.getByRole('menuitem', { name: 'Beta' });

        beta.focus();
        fireEvent.keyDown(beta, { key: 'z' });

        expect(beta).toHaveFocus();
    });

    it('matches an entry label after its decorative aria-hidden glyph', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    <span aria-hidden="true">∿</span>Sine
                </button>
                <button role="menuitem" type="button">
                    Square
                </button>
                <button role="menuitem" type="button">
                    Beta
                </button>
            </DawContextMenuSurface>
        );

        const beta = screen.getByRole('menuitem', { name: 'Beta' });

        beta.focus();
        fireEvent.keyDown(beta, { key: 's' });

        expect(screen.getByRole('menuitem', { name: 'Sine' })).toHaveFocus();
    });

    it('ignores a DawMenuButton leading glyph without aria-hidden during typeahead', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <DawMenuButton role="menuitem" leadingContent={<span>✦</span>}>
                    Normalize
                </DawMenuButton>
                <DawMenuButton role="menuitem">Reverse</DawMenuButton>
            </DawContextMenuSurface>
        );

        const normalize = screen.getByRole('menuitem', { name: /Normalize/ });
        const reverse = screen.getByRole('menuitem', { name: 'Reverse' });

        reverse.focus();
        fireEvent.keyDown(reverse, { key: 'n' });

        expect(normalize).toHaveFocus();
    });

    it('does not treat Space as typeahead input', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Beta
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const beta = screen.getByRole('menuitem', { name: 'Beta' });

        alpha.focus();
        expect(fireEvent.keyDown(alpha, { key: ' ' })).toBe(true);
        expect(alpha).toHaveFocus();

        fireEvent.keyDown(alpha, { key: 'b' });
        expect(beta).toHaveFocus();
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

        expect(screen.getByRole('menuitem', { name: 'Item' })).toHaveFocus();

        fireEvent.click(screen.getByRole('button', { name: 'Close context menu' }));

        expect(opener).toHaveFocus();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('leaves an ArrowDown a consumer has already handled to the consumer', () => {
        const focused_entries: string[] = [];

        render(
            <DawContextMenuSurface
                role="menu"
                x={10}
                y={20}
                onKeyDown={(event) => {
                    if (event.key !== 'ArrowDown') {
                        return;
                    }
                    event.preventDefault();
                    screen.getByRole('menuitem', { name: 'Third' }).focus();
                }}
            >
                <button onFocus={() => focused_entries.push('First')} role="menuitem" type="button">
                    First
                </button>
                <button onFocus={() => focused_entries.push('Second')} role="menuitem" type="button">
                    Second
                </button>
                <button onFocus={() => focused_entries.push('Third')} role="menuitem" type="button">
                    Third
                </button>
            </DawContextMenuSurface>
        );

        screen.getByRole('menuitem', { name: 'First' }).focus();
        focused_entries.length = 0;
        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'First' }), { key: 'ArrowDown' });

        expect(screen.getByRole('menuitem', { name: 'Third' })).toHaveFocus();
        expect(focused_entries).toEqual(['Third']);
    });

    it('keeps the surface focused on open with custom key handling and still moves to the first typeahead match', () => {
        render(
            <DawContextMenuSurface
                role="menu"
                x={10}
                y={20}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                    }
                }}
            >
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Bravo
                </button>
                <button role="menuitem" type="button">
                    Blue
                </button>
            </DawContextMenuSurface>
        );

        const menu = screen.getByRole('menu');
        expect(menu).toHaveFocus();

        fireEvent.keyDown(menu, { key: 'b' });

        expect(screen.getByRole('menuitem', { name: 'Bravo' })).toHaveFocus();
    });

    it('moves to the next matching entry from a manually focused entry when a custom handler leaves letters unprevented', () => {
        render(
            <DawContextMenuSurface
                role="menu"
                x={10}
                y={20}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                    }
                }}
            >
                <button role="menuitem" type="button">
                    Alpha
                </button>
                <button role="menuitem" type="button">
                    Bravo
                </button>
                <button role="menuitem" type="button">
                    Blue
                </button>
            </DawContextMenuSurface>
        );

        const alpha = screen.getByRole('menuitem', { name: 'Alpha' });
        const bravo = screen.getByRole('menuitem', { name: 'Bravo' });

        alpha.focus();
        fireEvent.keyDown(alpha, { key: 'b' });

        expect(bravo).toHaveFocus();
    });

    it('leaves ArrowDown alone inside an embedded control', () => {
        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button role="menuitem" type="button">
                    First
                </button>
                <input aria-label="Clip name" />
            </DawContextMenuSurface>
        );

        const input = screen.getByRole('textbox', { name: 'Clip name' });
        input.focus();

        expect(fireEvent.keyDown(input, { key: 'ArrowDown' })).toBe(true);
        expect(input).toHaveFocus();
    });

    it('leaves Enter and Space to native button activation', () => {
        const handle_activate = vi.fn();

        render(
            <DawContextMenuSurface role="menu" x={10} y={20}>
                <button onClick={handle_activate} role="menuitem" type="button">
                    Activate
                </button>
            </DawContextMenuSurface>
        );

        const button = screen.getByRole('menuitem', { name: 'Activate' });
        button.focus();

        expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
        expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true);
        expect(handle_activate).not.toHaveBeenCalled();

        fireEvent.click(button);
        expect(handle_activate).toHaveBeenCalledOnce();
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
