import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DawMoreTabStrip } from '../DawMoreTabStrip';

import type { DawTabStripItem } from '../DawTabStrip';

const ITEMS: DawTabStripItem<string>[] = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta' },
    { id: 'c', label: 'Gamma', attributes: { 'data-onboarding': 'gamma' } },
    { id: 'd', label: 'Delta' },
];

// Every tab measures 100px and the "N more" key 60px unless a case gives its count another width.
const TAB_WIDTH = 100;
const KEY_WIDTH = 60;
const layoutState: { width: number; keyWidths: Record<number, number> } = { width: 500, keyWidths: {} };
const resizeObservers: TestResizeObserver[] = [];

const restorers: (() => void)[] = [];

const mockLayout = () => {
    const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get(this: HTMLElement) {
            if (this.getAttribute('role') === 'tab') {
                return TAB_WIDTH;
            }
            const count = /^(\d+) more$/.exec(this.textContent)?.[1];
            if (count === undefined) {
                return 0;
            }
            return layoutState.keyWidths[Number(count)] ?? KEY_WIDTH;
        },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => layoutState.width,
    });
    restorers.push(() => {
        if (offsetWidth) {
            Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidth);
        }
        if (clientWidth) {
            Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidth);
        }
    });
};

class TestResizeObserver {
    private readonly callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        resizeObservers.push(this);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
        const index = resizeObservers.indexOf(this);
        if (index !== -1) {
            resizeObservers.splice(index, 1);
        }
    }
    trigger(): void {
        this.callback([], this);
    }
}

const renderStrip = (activeId = 'a') => {
    const onChange = vi.fn();
    const view = render(
        <DawMoreTabStrip
            label="Bottom dock"
            idPrefix="dock-tab"
            items={ITEMS}
            activeId={activeId}
            onChange={onChange}
        />
    );
    return {
        onChange,
        rerender: (nextActiveId: string) =>
            view.rerender(
                <DawMoreTabStrip
                    label="Bottom dock"
                    idPrefix="dock-tab"
                    items={ITEMS}
                    activeId={nextActiveId}
                    onChange={onChange}
                />
            ),
    };
};

// Hidden tabs keep `role="tab"` when queried with `hidden: true`, but their accessible name
// becomes empty once `hidden` is set, so match them by text content.
const tab = (name: string): HTMLElement => {
    const match = screen.getAllByRole('tab', { hidden: true }).find((element) => element.textContent === name);
    if (!match) {
        throw new Error(`Unable to find tab with text "${name}"`);
    }
    return match;
};
const moreKey = (): HTMLElement => screen.getByRole('button', { name: /more tabs?$/ });
const openMenu = (): void => {
    fireEvent.pointerDown(moreKey(), { pointerId: 1 });
};

// Narrows the row, then runs the resize observers the way a browser would.
const resizeRow = (width: number): void => {
    layoutState.width = width;
    act(() => {
        for (const observer of [...resizeObservers]) {
            observer.trigger();
        }
    });
};

beforeEach(() => {
    layoutState.width = 500;
    layoutState.keyWidths = {};
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    mockLayout();
});

afterEach(() => {
    vi.unstubAllGlobals();
    resizeObservers.length = 0;
    for (const restore of restorers.splice(0)) {
        restore();
    }
});

describe('DawMoreTabStrip', () => {
    it('shows every tab and no more key when the tabs fit', () => {
        renderStrip();

        expect(screen.getByRole('tablist', { name: 'Bottom dock' })).toBeInTheDocument();
        expect(screen.getAllByRole('tab')).toHaveLength(4);
        expect(screen.queryByRole('button', { name: /more tabs?$/ })).toBeNull();
    });

    it('takes the tabs that do not fit out of the row and counts them on the more key', () => {
        layoutState.width = 260;
        renderStrip();

        expect(tab('Alpha')).not.toHaveAttribute('hidden');
        expect(tab('Beta')).not.toHaveAttribute('hidden');
        expect(tab('Gamma')).toHaveAttribute('hidden');
        expect(tab('Delta')).toHaveAttribute('hidden');
        expect(moreKey()).toHaveAttribute('aria-haspopup', 'menu');
        expect(moreKey()).toHaveTextContent('2 more');
    });

    it('names a single hidden tab in the singular', () => {
        layoutState.width = 390;
        renderStrip();

        expect(screen.getByRole('button', { name: '1 more tab' })).toHaveTextContent('1 more');
    });

    it('settles when the key width depends on its count, instead of flipping the hidden tabs', () => {
        // With "2 more" wider than the others, a width taken fresh each pass would hide 2, then 3, then 2 again.
        layoutState.width = 300;
        layoutState.keyWidths = { 2: 150 };
        renderStrip();

        expect(tab('Alpha')).not.toHaveAttribute('hidden');
        expect(tab('Beta')).toHaveAttribute('hidden');
        expect(tab('Gamma')).toHaveAttribute('hidden');
        expect(tab('Delta')).toHaveAttribute('hidden');
        expect(screen.getByRole('button', { name: '3 more tabs' })).toBeInTheDocument();
    });

    it('lists the hidden tabs in their normal order and chooses one', () => {
        layoutState.width = 260;
        const { onChange, rerender } = renderStrip();

        openMenu();
        const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
        expect(names).toEqual(['Gamma', 'Delta']);

        fireEvent.click(screen.getByRole('menuitem', { name: 'Delta' }));
        expect(onChange).toHaveBeenCalledWith('d');

        rerender('d');
        expect(tab('Delta')).toHaveAttribute('aria-selected', 'true');
        expect(tab('Delta')).not.toHaveAttribute('hidden');
        expect(tab('Delta')).toHaveFocus();
    });

    it('moves focus with the arrows across the shown tabs only', () => {
        layoutState.width = 260;
        renderStrip();

        act(() => tab('Alpha').focus());
        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });
        expect(tab('Beta')).toHaveFocus();

        fireEvent.keyDown(tab('Beta'), { key: 'ArrowRight' });
        expect(tab('Alpha')).toHaveFocus();
    });

    it('moves focus to the selected tab when a resize hides the focused tab', () => {
        renderStrip();
        act(() => tab('Gamma').focus());

        resizeRow(260);

        expect(tab('Gamma')).toHaveAttribute('hidden');
        expect(tab('Alpha')).toHaveFocus();
    });

    it('keeps the selected tab shown even when it would otherwise be hidden', () => {
        layoutState.width = 260;
        renderStrip('d');

        expect(tab('Delta')).not.toHaveAttribute('hidden');
        expect(tab('Gamma')).toHaveAttribute('hidden');
    });

    it('keeps the more key mounted and focused through a tab-set change', () => {
        layoutState.width = 260;
        const onChange = vi.fn();
        const strip = (items: DawTabStripItem<string>[]) => (
            <DawMoreTabStrip label="Bottom dock" idPrefix="dock-tab" items={items} activeId="a" onChange={onChange} />
        );
        const view = render(strip(ITEMS));
        act(() => moreKey().focus());

        view.rerender(strip([...ITEMS, { id: 'e', label: 'Epsilon' }]));

        expect(moreKey()).toHaveFocus();
    });

    it('focuses the selected tab when the key goes while it has focus', () => {
        layoutState.width = 260;
        renderStrip();
        act(() => moreKey().focus());

        resizeRow(500);

        expect(screen.queryByRole('button', { name: /more tabs?$/ })).toBeNull();
        expect(tab('Alpha')).toHaveFocus();
    });

    it('focuses the selected tab when the row widens while the menu is open', () => {
        layoutState.width = 260;
        renderStrip();
        openMenu();
        expect(screen.getAllByRole('menuitem')).toHaveLength(2);

        resizeRow(500);

        expect(screen.queryByRole('menu')).toBeNull();
        expect(tab('Alpha')).toHaveFocus();
    });
});
