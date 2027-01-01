import { useLayoutEffect, useRef } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DawTabStrip, getDawTabId, type DawTabStripItem } from '../DawTabStrip';

const ITEMS: DawTabStripItem<string>[] = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta', activeClassName: 'is-active-beta', className: 'always-beta' },
    { id: 'c', label: 'Gamma', attributes: { 'data-testid': 'gamma-tab', 'data-onboarding': 'gamma' } },
];

type StripOverrides = Partial<Parameters<typeof DawTabStrip<string>>[0]>;

const renderStrip = (overrides: StripOverrides = {}) => {
    const onChange = vi.fn();
    const props = {
        label: 'Letters',
        idPrefix: 'letters-tab',
        items: ITEMS,
        activeId: 'a',
        onChange,
        ...overrides,
    };
    const view = render(<DawTabStrip {...props} />);
    return { onChange, props, rerender: (next: StripOverrides) => view.rerender(<DawTabStrip {...props} {...next} />) };
};

const tab = (name: string): HTMLElement => screen.getByRole('tab', { name });

const scrollMetricRestorers: (() => void)[] = [];

// jsdom lays nothing out, so the scroll metrics the strip reads are defined on the prototype and
// removed again after each case.
const mockScrollMetrics = (state: { scrollWidth: number; clientWidth: number; scrollLeft: number }) => {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => state.scrollWidth });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => state.clientWidth });
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
        configurable: true,
        get: () => state.scrollLeft,
        set: (value: number) => {
            state.scrollLeft = value;
        },
    });
    scrollMetricRestorers.push(() => {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
        Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollLeft');
    });
    return state;
};

afterEach(() => {
    vi.restoreAllMocks();
    for (const restore of scrollMetricRestorers.splice(0)) {
        restore();
    }
});

describe('DawTabStrip semantics', () => {
    it('exposes a named tablist of tabs with exactly the active tab selected', () => {
        renderStrip({ activeId: 'b' });

        expect(screen.getByRole('tablist', { name: 'Letters' })).toBeInTheDocument();
        expect(screen.getAllByRole('tab')).toHaveLength(3);
        expect(tab('Alpha')).toHaveAttribute('aria-selected', 'false');
        expect(tab('Beta')).toHaveAttribute('aria-selected', 'true');
        expect(tab('Gamma')).toHaveAttribute('aria-selected', 'false');
    });

    it('labels the selected tab in the choice colour and the others in the quiet one', () => {
        renderStrip({ activeId: 'a' });

        expect(tab('Alpha')).toHaveClass('text-choice');
        expect(tab('Alpha')).not.toHaveClass('text-choice-idle');
        expect(tab('Gamma')).toHaveClass('text-choice-idle');
        expect(tab('Gamma')).not.toHaveClass('text-choice');
    });

    it('gives each tab a stable DOM id built from the prefix', () => {
        renderStrip();

        expect(tab('Beta')).toHaveAttribute('id', getDawTabId('letters-tab', 'b'));
        expect(tab('Beta')).toHaveAttribute('id', 'letters-tab-b');
    });

    it('points aria-controls at the panel only when the caller provides one', () => {
        const { rerender } = renderStrip({ panelId: 'letters-panel' });
        expect(tab('Alpha')).toHaveAttribute('aria-controls', 'letters-panel');
        expect(tab('Gamma')).toHaveAttribute('aria-controls', 'letters-panel');

        rerender({ panelId: undefined });
        expect(tab('Alpha')).not.toHaveAttribute('aria-controls');
    });

    it('keeps only the selected tab in the tab order', () => {
        renderStrip({ activeId: 'b' });

        expect(tab('Alpha')).toHaveAttribute('tabindex', '-1');
        expect(tab('Beta')).toHaveAttribute('tabindex', '0');
        expect(tab('Gamma')).toHaveAttribute('tabindex', '-1');
    });

    it('falls back to the first tab as the tab stop when the active id is not in the strip', () => {
        renderStrip({ activeId: 'missing' });

        expect(tab('Alpha')).toHaveAttribute('tabindex', '0');
        expect(tab('Beta')).toHaveAttribute('tabindex', '-1');
    });

    it('applies per-tab classes and attributes, with the active class only on the selected tab', () => {
        const { rerender } = renderStrip({ activeId: 'a' });
        expect(tab('Beta').className).toContain('always-beta');
        expect(tab('Beta').className).not.toContain('is-active-beta');
        expect(screen.getByTestId('gamma-tab')).toHaveAttribute('data-onboarding', 'gamma');

        rerender({ activeId: 'b' });
        expect(tab('Beta').className).toContain('is-active-beta');
    });

    it('lies a nested strip chosen tab flat on the quiet fill, with the bright label and no recess', () => {
        renderStrip({ activeId: 'a', placement: 'nested' });

        expect(tab('Alpha')).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(tab('Alpha')).not.toHaveClass('daw-recess');
        expect(tab('Beta')).toHaveClass('text-choice-idle', 'hover:bg-choice-fill-hover', 'hover:text-choice');
    });

    it('draws a nested strip as one 26px group with a line round it and each tab flat inside', () => {
        renderStrip({ activeId: 'a', placement: 'nested' });

        const tablist = screen.getByRole('tablist', { name: 'Letters' });
        expect(tablist.parentElement).toHaveClass('h-[26px]', 'border', 'border-edge-sheet', 'p-px', 'rounded-sm');
        expect(tablist).toHaveClass('gap-0');
        expect(tablist).not.toHaveClass('gap-0.5');
        for (const element of screen.getAllByRole('tab')) {
            expect(element).toHaveClass('h-[22px]', 'm-0', 'rounded-[3px]', 'before:inset-y-0');
            expect(element).not.toHaveClass('my-1', 'h-[25px]', 'rounded-md');
        }
    });

    it('presses the selected tab into the sheet with the bright label, and leaves the others flat with the dim label', () => {
        const { rerender } = renderStrip({ activeId: 'a' });
        expect(tab('Alpha')).toHaveClass('daw-recess', 'text-choice');
        expect(tab('Beta')).not.toHaveClass('daw-recess');
        expect(tab('Beta')).not.toHaveClass('text-choice');
        expect(tab('Beta')).toHaveClass('text-choice-idle');

        rerender({ activeId: 'b' });
        expect(tab('Beta')).toHaveClass('daw-recess', 'text-choice');
        expect(tab('Alpha')).not.toHaveClass('daw-recess');
        expect(tab('Alpha')).not.toHaveClass('text-choice');
        expect(tab('Alpha')).toHaveClass('text-choice-idle');
    });

    it('lets a tab section colour on its selected label override the strip choice colour', () => {
        renderStrip({
            activeId: 'a',
            items: [
                { id: 'a', label: 'Alpha', activeClassName: 'text-key-label hover:text-key-label' },
                { id: 'b', label: 'Beta' },
            ],
        });

        expect(tab('Alpha')).toHaveClass('daw-recess', 'text-key-label');
        expect(tab('Alpha')).not.toHaveClass('text-choice');
    });

    it('draws no line, lamp or frame on any tab, and keeps the tabs on the sheet', () => {
        renderStrip({ activeId: 'a' });
        const tablist = screen.getByRole('tablist', { name: 'Letters' });

        expect(tablist.parentElement).not.toHaveClass('daw-inset-surface');
        expect(tablist.parentElement).not.toHaveClass('daw-recess');
        expect(tab('Alpha')).not.toHaveClass('daw-key-on-line');
        expect(tab('Alpha')).not.toHaveClass('daw-key-on');
        expect(tab('Alpha')).not.toHaveClass('shadow-[inset_0_-1.5px_0_var(--color-lit)]');
        expect(tab('Alpha')).toHaveClass('rounded-md');
        expect(tab('Alpha')).toHaveClass('h-[25px]', 'my-1');
        expect(tab('Alpha')).toHaveClass('relative', 'before:absolute', 'before:inset-x-0', 'before:-inset-y-[1.5px]');
    });

    it('shows keyboard focus on the selected and the unselected tab', () => {
        renderStrip({ activeId: 'a' });

        expect(tab('Alpha')).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
        expect(tab('Beta')).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
    });

    it('marks only the selected tab with the forced-colours foot', () => {
        renderStrip({ activeId: 'a' });

        expect(tab('Alpha')).toHaveClass('daw-forced-on');
        expect(tab('Beta')).not.toHaveClass('daw-forced-on');
    });

    it('keeps a focus outline under forced colours, where the ring shadow is dropped', () => {
        renderStrip({ activeId: 'a' });

        expect(tab('Alpha')).toHaveClass('focus-visible:daw-forced-focus');
        expect(tab('Beta')).toHaveClass('focus-visible:daw-forced-focus');
    });

    it('lets a caller override the tab padding for its strip', () => {
        renderStrip({ tabClassName: 'px-[7px]' });

        expect(tab('Alpha')).toHaveClass('px-[7px]');
        expect(tab('Alpha')).not.toHaveClass('px-[11px]');
    });

    it('keeps a keyboard-focused tab clear of the opaque scroll arrows', () => {
        renderStrip();

        expect(screen.getByRole('tablist', { name: 'Letters' })).toHaveClass('scroll-px-9');
    });

    it('reports the clicked tab, including the already selected one', () => {
        const { onChange } = renderStrip({ activeId: 'a' });

        fireEvent.click(tab('Gamma'));
        fireEvent.click(tab('Alpha'));

        expect(onChange.mock.calls).toEqual([['c'], ['a']]);
    });
});

describe('DawTabStrip focus recovery', () => {
    it('moves focus to the active survivor when the focused tab is removed', () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();

        rerender({ items: ITEMS.filter((item) => item.id !== 'b'), activeId: 'a' });

        expect(tab('Alpha')).toHaveAttribute('tabindex', '0');
        expect(tab('Alpha')).toHaveFocus();
    });

    it('moves focus to the active survivor when the browser blurs the focused tab as it is removed (Chromium)', () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();

        act(() => {
            // Chromium blurs the focused element (relatedTarget null) during removal before layout effects run.
            tab('Beta').blur();
            rerender({ items: ITEMS.filter((item) => item.id !== 'b'), activeId: 'a' });
        });

        expect(tab('Alpha')).toHaveFocus();
    });

    it('moves focus to the fallback survivor when the focused active tab is removed', () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();

        rerender({ items: ITEMS.filter((item) => item.id !== 'b'), activeId: 'b' });

        expect(tab('Alpha')).toHaveAttribute('tabindex', '0');
        expect(tab('Alpha')).toHaveFocus();
    });

    it('keeps focus on the same tab when an unrelated tab is removed', () => {
        const { rerender } = renderStrip({ activeId: 'c' });
        const focusedTab = tab('Beta');
        focusedTab.focus();

        rerender({ items: ITEMS.slice(1), activeId: 'c' });

        expect(tab('Beta')).toBe(focusedTab);
        expect(tab('Beta')).toHaveFocus();

        rerender({ items: ITEMS.slice(2), activeId: 'c' });

        expect(tab('Gamma')).toHaveFocus();
    });

    const FocusOutside = ({ enabled }: { enabled: boolean }) => {
        const outsideRef = useRef<HTMLButtonElement>(null);
        // This earlier sibling runs after the tab unmounts but before DawTabStrip's recovery layout effect.
        useLayoutEffect(() => {
            if (enabled) {
                outsideRef.current?.focus();
            }
        }, [enabled]);
        return <button ref={outsideRef}>Outside</button>;
    };

    it('does not reclaim focus deliberately moved outside the strip', () => {
        const onChange = vi.fn();
        const view = render(
            <>
                <FocusOutside enabled={false} />
                <DawTabStrip label="Letters" idPrefix="letters-tab" items={ITEMS} activeId="b" onChange={onChange} />
            </>
        );
        tab('Beta').focus();

        view.rerender(
            <>
                <FocusOutside enabled />
                <DawTabStrip
                    label="Letters"
                    idPrefix="letters-tab"
                    items={ITEMS.filter((item) => item.id !== 'b')}
                    activeId="a"
                    onChange={onChange}
                />
            </>
        );

        expect(screen.getByRole('button', { name: 'Outside' })).toHaveFocus();
    });

    it('does not reclaim focus on a later items update after outside retarget during unmount', () => {
        const onChange = vi.fn();
        const view = render(
            <>
                <FocusOutside enabled={false} />
                <DawTabStrip label="Letters" idPrefix="letters-tab" items={ITEMS} activeId="b" onChange={onChange} />
            </>
        );
        tab('Beta').focus();

        view.rerender(
            <>
                <FocusOutside enabled />
                <DawTabStrip
                    label="Letters"
                    idPrefix="letters-tab"
                    items={ITEMS.filter((item) => item.id !== 'b')}
                    activeId="a"
                    onChange={onChange}
                />
            </>
        );
        const outside = screen.getByRole('button', { name: 'Outside' });
        expect(outside).toHaveFocus();

        outside.blur();
        expect(document.body).toHaveFocus();

        view.rerender(
            <>
                <FocusOutside enabled />
                <DawTabStrip
                    label="Letters"
                    idPrefix="letters-tab"
                    items={ITEMS.slice(0, 1)}
                    activeId="a"
                    onChange={onChange}
                />
            </>
        );

        expect(document.body).toHaveFocus();
    });

    it('does not steal focus when an empty strip is later repopulated', () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();

        rerender({ items: [], activeId: '' });
        expect(document.body).toHaveFocus();

        rerender({ items: ITEMS.slice(0, 1), activeId: 'a' });
        expect(document.body).toHaveFocus();
    });

    it('does not reclaim focus when the focused tab blurred to document.body before unmount', async () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();
        tab('Beta').blur();
        await act(async () => {});
        expect(document.body).toHaveFocus();

        rerender({ items: ITEMS.filter((item) => item.id !== 'b'), activeId: 'a' });

        expect(document.body).toHaveFocus();
    });

    it('ignores a stale blur from a previously focused tab', async () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();
        fireEvent.blur(tab('Beta'));
        tab('Gamma').focus();
        await act(async () => {});
        fireEvent.blur(tab('Beta'), { relatedTarget: tab('Gamma') });

        rerender({ items: ITEMS.slice(0, 2), activeId: 'b' });

        expect(tab('Beta')).toHaveFocus();
    });

    it('keeps recovery armed if the tab regains focus before the blur microtask runs', async () => {
        const { rerender } = renderStrip({ activeId: 'b' });
        tab('Beta').focus();
        tab('Beta').blur();
        tab('Beta').focus();
        await act(async () => {});

        rerender({ items: ITEMS.filter((item) => item.id !== 'b'), activeId: 'a' });

        expect(tab('Alpha')).toHaveFocus();
    });

    it('clears focus tracking immediately when blurring to another element', () => {
        const onChange = vi.fn();
        const view = render(
            <>
                <button type="button">Outside</button>
                <DawTabStrip label="Letters" idPrefix="letters-tab" items={ITEMS} activeId="b" onChange={onChange} />
            </>
        );
        const outside = screen.getByRole('button', { name: 'Outside' });
        tab('Beta').focus();
        fireEvent.blur(tab('Beta'), { relatedTarget: outside });
        outside.focus();
        outside.blur();
        expect(document.body).toHaveFocus();

        view.rerender(
            <>
                <button type="button">Outside</button>
                <DawTabStrip
                    label="Letters"
                    idPrefix="letters-tab"
                    items={ITEMS.filter((item) => item.id !== 'b')}
                    activeId="a"
                    onChange={onChange}
                />
            </>
        );

        expect(document.body).toHaveFocus();
    });
});

describe('DawTabStrip keyboard', () => {
    it('moves focus with the arrow keys and wraps at both ends without selecting', () => {
        const { onChange } = renderStrip({ activeId: 'a' });
        tab('Alpha').focus();

        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });
        expect(tab('Beta')).toHaveFocus();

        fireEvent.keyDown(tab('Beta'), { key: 'ArrowRight' });
        fireEvent.keyDown(tab('Gamma'), { key: 'ArrowRight' });
        expect(tab('Alpha')).toHaveFocus();

        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowLeft' });
        expect(tab('Gamma')).toHaveFocus();

        expect(onChange).not.toHaveBeenCalled();
    });

    it('jumps to the first and last tab with Home and End', () => {
        renderStrip({ activeId: 'b' });
        tab('Beta').focus();

        fireEvent.keyDown(tab('Beta'), { key: 'End' });
        expect(tab('Gamma')).toHaveFocus();

        fireEvent.keyDown(tab('Gamma'), { key: 'Home' });
        expect(tab('Alpha')).toHaveFocus();
    });

    it('prevents the default of a handled key and leaves other keys alone', () => {
        renderStrip();
        tab('Alpha').focus();

        expect(fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' })).toBe(false);
        expect(fireEvent.keyDown(tab('Beta'), { key: 'a' })).toBe(true);
        expect(fireEvent.keyDown(tab('Beta'), { key: 'ArrowDown' })).toBe(true);
    });

    it('keeps the keys it handles from reaching window-level shortcuts, and lets every other key through', () => {
        const windowKeydown = vi.fn<(event: KeyboardEvent) => void>();
        window.addEventListener('keydown', windowKeydown);
        try {
            renderStrip({ activeId: 'b' });
            tab('Beta').focus();

            for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) {
                fireEvent.keyDown(document.activeElement ?? tab('Beta'), { key });
            }
            expect(windowKeydown).not.toHaveBeenCalled();

            fireEvent.keyDown(tab('Beta'), { key: 'a' });
            fireEvent.keyDown(tab('Beta'), { key: ' ' });
            expect(windowKeydown.mock.calls.map(([event]) => event.key)).toEqual(['a', ' ']);
        } finally {
            window.removeEventListener('keydown', windowKeydown);
        }
    });

    it('ignores arrow keys held with a modifier so browser shortcuts survive', () => {
        renderStrip();
        tab('Alpha').focus();

        expect(fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight', altKey: true })).toBe(true);
        expect(tab('Alpha')).toHaveFocus();
    });

    it('does not move focus for a key pressed outside a tab', () => {
        renderStrip();

        fireEvent.keyDown(screen.getByRole('tablist'), { key: 'End' });

        expect(document.body).toHaveFocus();
    });
});

const rectAt = (left: number, right: number): DOMRect => ({
    left,
    right,
    x: left,
    y: 0,
    top: 0,
    bottom: 20,
    width: right - left,
    height: 20,
    toJSON: () => ({}),
});

// The scroller spans 0..300 and the tabs sit at fixed viewport positions, so a tab past either
// edge is hidden or under the 36px fade. Tabs not listed sit comfortably inside.
const mockTabPositions = (positions: Record<string, [number, number]>) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('role') === 'tablist') {
            return rectAt(0, 300);
        }
        const position = positions[this.textContent ?? ''];
        return position ? rectAt(position[0], position[1]) : rectAt(100, 150);
    });

describe('DawTabStrip reveal on selection', () => {
    it('scrolls a newly selected tab that is clipped on the right into view', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Gamma: [320, 420] });
        const { rerender } = renderStrip({ activeId: 'a' });
        expect(metrics.scrollLeft).toBe(0);

        rerender({ activeId: 'c' });

        // Gamma ends at 420; it must clear the 36px fade at 264, so 156px of scroll.
        expect(metrics.scrollLeft).toBe(156);
    });

    it('scrolls a newly selected tab that is clipped on the left into view', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 200 });
        mockTabPositions({ Alpha: [-120, -20] });
        const { rerender } = renderStrip({ activeId: 'c' });
        metrics.scrollLeft = 200;

        rerender({ activeId: 'a' });

        // Alpha starts at -120; it must clear the 36px fade at 36, so 156px back.
        expect(metrics.scrollLeft).toBe(44);
    });

    it('clears only the arrow width on the browser strip, so a revealed tab stays clear of the fade', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Gamma: [320, 420] });
        const { rerender } = renderStrip({ activeId: 'a', size: 'browser' });

        rerender({ activeId: 'c', size: 'browser' });

        // Gamma ends at 420; it must clear the 24px arrow at 276, so 144px of scroll.
        expect(metrics.scrollLeft).toBe(144);
    });

    it('leaves the scroll position alone when the selected tab is already visible', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 40 });
        mockTabPositions({ Beta: [60, 160] });
        const { rerender } = renderStrip({ activeId: 'a' });

        rerender({ activeId: 'b' });

        expect(metrics.scrollLeft).toBe(40);
    });

    it('reveals the selected tab when another tab appears in the strip', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Beta: [320, 420] });
        const { rerender } = renderStrip({ items: ITEMS.slice(0, 1), activeId: 'a' });
        expect(metrics.scrollLeft).toBe(0);

        // The strip gains a second tab and the selection moves onto it in the same render.
        rerender({ items: ITEMS.slice(0, 2), activeId: 'b' });

        // Beta ends at 420; it must clear the 36px fade at 264, so 156px of scroll.
        expect(metrics.scrollLeft).toBe(156);
    });

    it('scrolls a keyboard-focused tab that sits under the arrow clear of it', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Gamma: [320, 420] });
        renderStrip({ activeId: 'a' });
        tab('Alpha').focus();

        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });
        fireEvent.keyDown(tab('Beta'), { key: 'ArrowRight' });

        expect(tab('Gamma')).toHaveFocus();
        // Gamma ends at 420; it must clear the 36px fade at 264, so 156px of scroll.
        expect(metrics.scrollLeft).toBe(156);
    });
});

/**
 * jsdom answers `:focus-visible` for any focused element. This gives the answer a browser gives for a button
 * a pointer pressed.
 */
const mockFocusFromPointer = (): void => {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selectors: string) {
        return selectors !== ':focus-visible' && matches.call(this, selectors);
    });
};

describe('DawTabStrip reveal on keyboard focus', () => {
    it('reveals a tab clipped on the right that an arrow key moves to', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Beta: [250, 320] });
        renderStrip({ activeId: 'a' });
        act(() => tab('Alpha').focus());

        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });

        // Beta ends at 320; it must clear the 36px fade at 264, so 56px of scroll.
        expect(metrics.scrollLeft).toBe(56);
    });

    it('reveals a tab clipped on the left that an arrow key moves to', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Alpha: [-10, 60] });
        renderStrip({ activeId: 'c' });
        act(() => tab('Beta').focus());
        metrics.scrollLeft = 200;

        fireEvent.keyDown(tab('Beta'), { key: 'ArrowLeft' });

        // Alpha starts at -10; it must clear the 36px fade at 36, so 46px back.
        expect(metrics.scrollLeft).toBe(154);
    });

    it('reveals the last tab when End moves to it', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Gamma: [320, 420] });
        renderStrip({ activeId: 'a' });
        act(() => tab('Alpha').focus());

        fireEvent.keyDown(tab('Alpha'), { key: 'End' });

        expect(metrics.scrollLeft).toBe(156);
    });

    it('reveals the tab that keyboard focus lands on from outside the strip', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Alpha: [-10, 60] });
        renderStrip({ activeId: 'a' });
        metrics.scrollLeft = 200;

        act(() => tab('Alpha').focus());

        expect(metrics.scrollLeft).toBe(154);
    });

    it.each(['mouse', 'touch'])('does not move a clipped tab from under a %s press', (pointerType) => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Gamma: [280, 380] });
        const { onChange } = renderStrip({ activeId: 'a' });
        mockFocusFromPointer();

        fireEvent.pointerDown(tab('Gamma'), { pointerType });
        fireEvent.mouseDown(tab('Gamma'));
        act(() => tab('Gamma').focus());
        fireEvent.pointerUp(tab('Gamma'), { pointerType });
        fireEvent.click(tab('Gamma'));

        expect(metrics.scrollLeft).toBe(0);
        expect(onChange).toHaveBeenCalledWith('c');
    });
});

describe('DawTabStrip overflow affordance', () => {
    it('shows no scroll affordance when the tabs fit', async () => {
        mockScrollMetrics({ scrollWidth: 300, clientWidth: 300, scrollLeft: 0 });
        renderStrip();

        await waitFor(() => expect(screen.getByLabelText('Scroll tabs right')).toHaveAttribute('tabindex', '-1'));
        expect(screen.getByLabelText('Scroll tabs left')).toHaveAttribute('tabindex', '-1');
    });

    it('offers scrolling right only while more tabs exist on the right', async () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        renderStrip();

        await waitFor(() => expect(screen.getByLabelText('Scroll tabs right')).toHaveAttribute('tabindex', '0'));
        expect(screen.getByLabelText('Scroll tabs left')).toHaveAttribute('tabindex', '-1');

        metrics.scrollLeft = 150;
        fireEvent.scroll(screen.getByRole('tablist'));
        await waitFor(() => expect(screen.getByLabelText('Scroll tabs left')).toHaveAttribute('tabindex', '0'));
        expect(screen.getByLabelText('Scroll tabs right')).toHaveAttribute('tabindex', '0');

        metrics.scrollLeft = 300;
        fireEvent.scroll(screen.getByRole('tablist'));
        await waitFor(() => expect(screen.getByLabelText('Scroll tabs right')).toHaveAttribute('tabindex', '-1'));
        expect(screen.getByLabelText('Scroll tabs left')).toHaveAttribute('tabindex', '0');
    });

    it('moves focus to the selected tab when a focused scroll affordance becomes hidden', async () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        renderStrip({ activeId: 'b' });
        const scrollRight = screen.getByLabelText('Scroll tabs right');
        const selectedTab = tab('Beta');
        const focusSelectedTab = vi.spyOn(selectedTab, 'focus');
        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '0'));
        scrollRight.focus();
        expect(scrollRight).toHaveFocus();

        metrics.scrollWidth = 300;
        fireEvent.scroll(screen.getByRole('tablist'));

        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '-1'));
        await waitFor(() => expect(selectedTab).toHaveFocus());
        expect(focusSelectedTab).toHaveBeenCalledWith({ preventScroll: true });
    });

    it('keeps the scroll at the end and focuses a tab still in view when a focused scroll affordance becomes hidden', async () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        const positions: Record<string, [number, number]> = { Alpha: [10, 70] };
        mockTabPositions(positions);
        renderStrip();
        const scrollRight = screen.getByLabelText('Scroll tabs right');
        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '0'));
        scrollRight.focus();
        expect(scrollRight).toHaveFocus();

        // Keyboard scrolling reaches the end: the selected tab has left the viewport.
        positions.Alpha = [-280, -200];
        metrics.scrollWidth = 300;
        metrics.scrollLeft = 300;
        fireEvent.scroll(screen.getByRole('tablist'));

        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '-1'));
        await waitFor(() => expect(tab('Gamma')).toHaveFocus());
        expect(metrics.scrollLeft).toBe(300);
        const focused = tab('Gamma').getBoundingClientRect();
        expect(focused.left).toBeGreaterThanOrEqual(36);
        expect(focused.right).toBeLessThanOrEqual(300 - 36);
    });

    it('focuses a tab still in view when the left scroll affordance hides at the start', async () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 300 });
        const positions: Record<string, [number, number]> = { Gamma: [10, 70] };
        mockTabPositions(positions);
        renderStrip({ activeId: 'c' });
        const scrollLeft = screen.getByLabelText('Scroll tabs left');
        await waitFor(() => expect(scrollLeft).toHaveAttribute('tabindex', '0'));
        scrollLeft.focus();
        expect(scrollLeft).toHaveFocus();

        // Keyboard scrolling reaches the start: the selected tab has left the viewport.
        positions.Gamma = [250, 320];
        metrics.scrollLeft = 0;
        fireEvent.scroll(screen.getByRole('tablist'));

        await waitFor(() => expect(scrollLeft).toHaveAttribute('tabindex', '-1'));
        await waitFor(() => expect(tab('Alpha')).toHaveFocus());
        expect(metrics.scrollLeft).toBe(0);
        const focused = tab('Alpha').getBoundingClientRect();
        expect(focused.left).toBeGreaterThanOrEqual(36);
        expect(focused.right).toBeLessThanOrEqual(300 - 36);
    });

    it('moves focus to the first tab when the active id is absent and a focused scroll affordance becomes hidden', async () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        renderStrip({ activeId: 'missing' });
        const scrollRight = screen.getByLabelText('Scroll tabs right');
        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '0'));
        expect(tab('Alpha')).toHaveAttribute('tabindex', '0');
        scrollRight.focus();
        expect(scrollRight).toHaveFocus();

        metrics.scrollWidth = 300;
        fireEvent.scroll(screen.getByRole('tablist'));

        await waitFor(() => expect(scrollRight).toHaveAttribute('tabindex', '-1'));
        await waitFor(() => expect(tab('Alpha')).toHaveFocus());
    });

    it('scrolls the strip by a step when a scroll button is used', async () => {
        mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        const scrollBy = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollBy', { configurable: true, value: scrollBy });
        scrollMetricRestorers.push(() => Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy'));
        renderStrip();

        await waitFor(() => expect(screen.getByLabelText('Scroll tabs right')).toHaveAttribute('tabindex', '0'));
        fireEvent.click(screen.getByLabelText('Scroll tabs right'));

        expect(scrollBy).toHaveBeenCalledWith({ left: 80, behavior: 'smooth' });
    });

    it('renders an empty strip without tabs', () => {
        renderStrip({ items: [], activeId: '' });

        expect(screen.getByRole('tablist', { name: 'Letters' })).toBeInTheDocument();
        expect(screen.queryAllByRole('tab')).toHaveLength(0);
    });

    it('keeps the regular strip at 25px tall with tabs at their natural width', () => {
        renderStrip();

        expect(tab('Alpha')).toHaveClass('h-[25px]', 'shrink-0');
        expect(tab('Alpha')).not.toHaveClass('h-[26px]');
        expect(tab('Alpha')).not.toHaveClass('flex-1');
        expect(tab('Alpha')).not.toHaveClass('min-w-max');
    });

    it('makes the browser strip 26px tall and leaves its tabs at their natural width', () => {
        renderStrip({ size: 'browser' });

        expect(tab('Alpha')).toHaveClass('h-[26px]', 'shrink-0');
        expect(tab('Alpha')).not.toHaveClass('h-[25px]');
        expect(tab('Alpha')).not.toHaveClass('flex-1');
    });

    it('shares the strip among equal tabs that never shrink below their label', () => {
        renderStrip({ size: 'browser', equalWidth: true });

        for (const name of ['Alpha', 'Beta', 'Gamma']) {
            expect(tab(name)).toHaveClass('h-[26px]', 'flex-1', 'min-w-max');
            expect(tab(name)).not.toHaveClass('shrink-0');
        }
    });
});

describe('DawTabStrip sizes', () => {
    const row = (): HTMLElement | null => screen.getByRole('tablist').parentElement;

    it.each([
        { size: 'regular', box: ['h-[25px]', 'my-1', 'mx-px', 'px-[11px]', 'text-[12px]'], footLine: false },
        { size: 'browser', box: ['h-[26px]', 'my-1', 'mx-px', 'px-[11px]', 'text-[12px]'], footLine: false },
        { size: 'panel', box: ['h-[35px]', 'text-[12.5px]', 'leading-[1.3]'], footLine: true },
        { size: 'title', box: ['h-[28px]', 'rounded-sm', 'px-3', 'text-[12.5px]', 'leading-[1.3]'], footLine: false },
    ] as const)('draws the $size size', ({ size, box, footLine }) => {
        renderStrip({ size });

        expect(tab('Alpha')).toHaveClass(...box);
        expect(row()?.classList.contains('border-b')).toBe(footLine);
        expect(screen.getByRole('tablist')).toHaveClass('gap-0.5');
    });

    it('makes a title tab its own face, with no margin, stretched hit area or inner shape', () => {
        renderStrip({ size: 'title' });

        for (const className of ['my-1', 'mx-px', 'before:absolute']) {
            expect(tab('Alpha')).not.toHaveClass(className);
        }
        expect(tab('Alpha').querySelector('[data-slot="tab-shape"]')).toBeNull();
        expect(tab('Alpha')).toHaveClass('daw-recess', 'daw-forced-on', 'text-choice');
        expect(tab('Beta')).toHaveClass('text-choice-idle', 'hover:text-choice');
        expect(tab('Beta')).not.toHaveClass('daw-recess');
    });

    it('keeps a title tab focus line inside the tab, where the scroller cannot clip it', () => {
        renderStrip({ size: 'title' });

        expect(tab('Alpha')).toHaveClass(
            'focus-visible:ring-1',
            'focus-visible:ring-inset',
            'focus-visible:ring-ring',
            'focus-visible:daw-forced-focus'
        );
    });

    it('scrolls, reveals and moves focus at the title size as the regular strip does', () => {
        const metrics = mockScrollMetrics({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
        mockTabPositions({ Beta: [320, 420] });
        renderStrip({ size: 'title' });
        act(() => tab('Alpha').focus());

        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });

        expect(tab('Beta')).toHaveFocus();
        // Beta ends at 420; it must clear the 36px fade at 264, so 156px of scroll.
        expect(metrics.scrollLeft).toBe(156);
        expect(screen.getByRole('tablist')).toHaveClass('overflow-x-auto', 'scrollbar-none!', 'scroll-px-9');
    });
});

describe('DawTabStrip lamp', () => {
    const lamp = (name: string | RegExp): HTMLElement | null =>
        screen.getByRole('tab', { name }).querySelector('[data-slot="tab-lamp"]');
    const lampItems = (on: boolean): DawTabStripItem<string>[] => [
        { id: 'a', label: 'Alpha', lamp: { on, label: 'Modulated' } },
        { id: 'b', label: 'Beta' },
    ];

    it('reads the lamp label after the tab label while the lamp is on', () => {
        renderStrip({ items: lampItems(true) });

        expect(screen.getByRole('tab', { name: 'Alpha, Modulated' })).toBeInTheDocument();
        expect(screen.getByText(', Modulated')).toHaveClass('sr-only');
    });

    it('reads nothing extra while the lamp is off, and keeps its place', () => {
        renderStrip({ items: lampItems(false) });

        expect(tab('Alpha')).toHaveTextContent(/^Alpha$/u);
        expect(lamp('Alpha')).toHaveClass('size-1', 'shrink-0', 'mr-[3px]');
    });

    it.each([
        { on: true, name: 'First letter, Modulated' },
        { on: false, name: 'First letter' },
    ])('names a tab that has its own aria-label "$name" with the lamp on: $on', ({ on, name }) => {
        renderStrip({
            items: [
                {
                    id: 'a',
                    label: 'Alpha',
                    lamp: { on, label: 'Modulated' },
                    attributes: { 'aria-label': 'First letter' },
                },
            ],
        });

        expect(screen.getByRole('tab')).toHaveAccessibleName(name);
    });

    it('lights the lamp amber while on and leaves it unlit while off, hidden from the reader', () => {
        const { rerender } = renderStrip({ items: lampItems(true) });
        expect(lamp(/^Alpha/u)).toHaveClass('daw-led', '[--lamp:var(--color-lamp)]');
        expect(lamp(/^Alpha/u)).not.toHaveClass('bg-(--color-lamp-off)');
        expect(lamp(/^Alpha/u)).toHaveAttribute('aria-hidden', 'true');

        rerender({ items: lampItems(false) });
        expect(lamp('Alpha')).toHaveClass('bg-(--color-lamp-off)');
        expect(lamp('Alpha')).not.toHaveClass('daw-led');
    });

    it('tells off from on by shape under forced colours', () => {
        const { rerender } = renderStrip({ items: lampItems(false) });

        // `daw-led` fills a lit lamp with Highlight; an unlit one is a ring.
        expect(lamp('Alpha')).toHaveClass(
            'forced-colors:border',
            'forced-colors:border-[CanvasText]',
            'forced-colors:bg-[Canvas]'
        );

        rerender({ items: lampItems(true) });
        expect(lamp(/^Alpha/u)).toHaveClass('daw-led');
        expect(lamp(/^Alpha/u)).not.toHaveClass('forced-colors:border');
        expect(lamp(/^Alpha/u)).not.toHaveClass('forced-colors:border-[CanvasText]');
        expect(lamp(/^Alpha/u)).not.toHaveClass('forced-colors:bg-[Canvas]');
    });

    it('draws no lamp on a tab that has none', () => {
        renderStrip({ items: lampItems(true) });

        expect(lamp('Beta')).toBeNull();
    });

    it('draws the lamp inside the pressed shape of a panel tab', () => {
        renderStrip({ items: lampItems(true), size: 'panel' });

        expect(lamp(/^Alpha/u)?.parentElement).toHaveAttribute('data-slot', 'tab-shape');
    });
});

describe('DawTabStrip panel size', () => {
    const shape = (name: string): HTMLElement | null => tab(name).querySelector('[data-slot="tab-shape"]');

    it('gives each tab a 35px box with no margin and no stretched hit area, so neighbours never overlap', () => {
        renderStrip({ size: 'panel' });

        for (const name of ['Alpha', 'Beta', 'Gamma']) {
            expect(tab(name)).toHaveClass('h-[35px]', 'shrink-0');
            expect(tab(name)).not.toHaveClass('mx-px');
            expect(tab(name)).not.toHaveClass('my-1');
            expect(tab(name)).not.toHaveClass('px-[11px]');
            expect(tab(name)).not.toHaveClass('before:absolute');
            expect(tab(name)).not.toHaveClass('daw-recess');
        }
        // 8px in, unless a frame round the strip gives its own inner edge.
        expect(screen.getByRole('tablist')).toHaveClass('gap-0.5', 'px-[var(--daw-tab-strip-side-padding,8px)]');
    });

    it('draws the 26px pressed shape inside the box, pressed in only on the selected tab', () => {
        renderStrip({ size: 'panel' });

        expect(shape('Alpha')).toHaveClass('h-[26px]', 'px-[11px]', 'daw-recess', 'daw-forced-on');
        expect(shape('Beta')).toHaveClass('h-[26px]', 'px-[11px]');
        expect(shape('Beta')).not.toHaveClass('daw-recess');
        expect(shape('Beta')).not.toHaveClass('daw-forced-on');
        expect(shape('Alpha')).toHaveTextContent('Alpha');
        expect(tab('Alpha')).toHaveClass('text-choice', 'text-[12.5px]', 'leading-[1.3]');
        // No weight of the tab's own. `Button`'s shared base still names `font-medium`, which generates nothing.
        expect(tab('Alpha').className).not.toMatch(/(?:^|\s)(?:font-normal|font-\[\d|\[font-weight:)/u);
        expect(tab('Beta')).toHaveClass('text-choice-idle');
    });

    it('draws a focus ring over the pressed shape as well as the forced-colours outline', () => {
        renderStrip({ size: 'panel' });

        expect(tab('Alpha')).toHaveClass(
            'focus-visible:after:absolute',
            'focus-visible:after:inset-0',
            'focus-visible:after:ring-1',
            'focus-visible:after:ring-inset',
            'focus-visible:after:ring-ring',
            'focus-visible:daw-forced-focus'
        );
        // The box's own ring would show as a second line round the one drawn over it.
        expect(tab('Alpha')).toHaveClass('focus-visible:ring-0');
        expect(tab('Alpha')).not.toHaveClass('focus-visible:ring-1');
        expect(tab('Alpha')).not.toHaveClass('focus-visible:ring-2');
    });

    it.each(['panel', 'browser', 'regular'] as const)('scrolls without a scrollbar at the %s size', (size) => {
        renderStrip({ size });

        expect(screen.getByRole('tablist')).toHaveClass('overflow-x-auto', 'scrollbar-none!');
    });

    it('draws the foot line under the tabs, and only at this size', () => {
        const { rerender } = renderStrip({ size: 'panel' });
        const row = (): HTMLElement | null => screen.getByRole('tablist').parentElement;

        expect(row()).toHaveClass('border-b', 'border-shadow-edge', 'shadow-[0_1px_0_var(--color-edge-sheet)]');

        rerender({ size: 'browser' });
        expect(row()).not.toHaveClass('border-b');
        expect(row()).not.toHaveClass('shadow-[0_1px_0_var(--color-edge-sheet)]');
        expect(screen.getByRole('tablist')).not.toHaveClass('px-[var(--daw-tab-strip-side-padding,8px)]');
        expect(shape('Alpha')).toBeNull();
    });

    it('keeps arrow keys and selection working', () => {
        const { onChange } = renderStrip({ size: 'panel' });

        tab('Alpha').focus();
        fireEvent.keyDown(tab('Alpha'), { key: 'ArrowRight' });
        expect(tab('Beta')).toHaveFocus();
        fireEvent.click(shape('Beta') ?? tab('Beta'));
        expect(onChange).toHaveBeenCalledWith('b');
    });
});
