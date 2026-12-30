import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { beginDragGesture, isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { createDefaultKit } from '../../../models/ToasterKit';
import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const DEVICE_ID = 'toaster-kits-1';

// The device window is not part of its module's public surface. This stands in for its listener, which closes the
// window on an Escape that nothing inside has handled.
const closeWindow = vi.fn();
let closeCandidate: KeyboardEvent | null = null;
function classifyEscape(event: KeyboardEvent): void {
    closeCandidate = isPlainEscapePress(event) && !isDragGestureActive() ? event : null;
}
function closeOnUnhandledEscape(event: KeyboardEvent): void {
    if (event === closeCandidate && !event.defaultPrevented) {
        closeWindow();
    }
}

const headerHosts: HTMLElement[] = [];

function createHeaderHost(): HTMLElement {
    const host = document.body.appendChild(document.createElement('div'));
    headerHosts.push(host);
    return host;
}

/** The header is portalled into hosts outside the panel, as it is into the device window's title row. */
function renderPanel(): void {
    registerToasterDevice(DEVICE_ID);
    const hosts = { preset: createHeaderHost(), actions: createHeaderHost(), tabs: createHeaderHost() };
    render(
        <DevicePanelHeaderProvider hosts={hosts}>
            <ToasterPanel deviceId={DEVICE_ID} />
        </DevicePanelHeaderProvider>
    );
}

function renderPanelWithoutPads(): void {
    registerToasterDevice(DEVICE_ID);
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, kit: { ...record.kit, pads: [] } } });
    render(<ToasterPanel deviceId={DEVICE_ID} />);
}

const kitsKey = (): HTMLElement => screen.getByRole('button', { name: 'Kits' });
const search = (): HTMLElement | null => screen.queryByRole('textbox', { name: 'Search Toaster kits' });
const knob = (name: string): HTMLElement => screen.getByRole('slider', { name });
const pressEscape = (target: Element): boolean => fireEvent.keyDown(target, { key: 'Escape' });

describe('Toaster kit list', () => {
    beforeEach(() => {
        closeWindow.mockClear();
        closeCandidate = null;
        window.addEventListener('keydown', classifyEscape, true);
        document.addEventListener('keydown', closeOnUnhandledEscape);
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        window.removeEventListener('keydown', classifyEscape, true);
        document.removeEventListener('keydown', closeOnUnhandledEscape);
        for (const host of headerHosts.splice(0)) {
            host.remove();
        }
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('presses the Kits key in only while it is expanded, without a lamp', () => {
        renderPanel();

        fireEvent.click(kitsKey());

        expect(kitsKey()).toHaveAttribute('aria-expanded', 'true');
        expect(kitsKey()).toHaveClass(
            'aria-expanded:daw-key-on',
            'aria-expanded:[--key-text:var(--color-text-primary)]'
        );
        expect(kitsKey()).not.toHaveAttribute('aria-pressed');
    });

    it.each([
        { from: 'the search field', target: () => screen.getByRole('textbox', { name: 'Search Toaster kits' }) },
        { from: 'a kit row', target: () => screen.getByRole('button', { name: 'Load kit Rye 909' }) },
        { from: 'the Kits key', target: kitsKey },
        { from: 'Next kit', target: () => screen.getByRole('button', { name: 'Next kit' }) },
        { from: 'a view tab', target: () => screen.getByRole('tab', { name: 'Pattern' }) },
        { from: 'a pad', target: () => screen.getByTestId('toaster-pad-0') },
        { from: 'a knob', target: () => knob('Hit') },
        { from: 'the panel itself', target: () => screen.getByRole('region', { name: 'Toaster controls' }) },
        { from: 'an untouched percent box', target: () => screen.getByRole('spinbutton', { name: /groove amount/ }) },
    ])('closes on Escape from $from, keeps the window open and focuses the Kits key', ({ target }) => {
        renderPanel();
        fireEvent.click(kitsKey());
        const from = target();
        act(() => from.focus());
        expect(from).toHaveFocus();

        const unhandled = pressEscape(from);

        expect(unhandled).toBe(false);
        expect(closeWindow).not.toHaveBeenCalled();
        expect(search()).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    // A click made by the keyboard counts no presses.
    it.each([
        { by: 'mouse', detail: 1 },
        { by: 'keyboard', detail: 0 },
    ])(
        'returns to the search field when its text is cleared by $by, so Escape then closes only the list',
        ({ detail }) => {
            renderPanel();
            fireEvent.click(kitsKey(), { detail });
            fireEvent.change(screen.getByRole('textbox', { name: 'Search Toaster kits' }), {
                target: { value: 'rye' },
            });
            const clear = screen.getByRole('button', { name: 'Clear search' });
            act(() => clear.focus());

            fireEvent.click(clear, { detail });

            const field = screen.getByRole('textbox', { name: 'Search Toaster kits' });
            expect(field).toHaveValue('');
            expect(field).toHaveFocus();

            const unhandled = pressEscape(document.activeElement ?? document.body);

            expect(unhandled).toBe(false);
            expect(closeWindow).not.toHaveBeenCalled();
            expect(search()).not.toBeInTheDocument();
        }
    );

    it('leaves Escape to the window while the list is closed', () => {
        renderPanel();

        expect(pressEscape(kitsKey())).toBe(true);
        expect(pressEscape(screen.getByRole('button', { name: 'Next kit' }))).toBe(true);
        expect(closeWindow).toHaveBeenCalledTimes(2);
    });

    it('lets an open pattern menu take Escape first', () => {
        renderPanel();
        const [first] = createDefaultKit().patterns;
        if (!first) {
            throw new Error('The default kit has a pattern');
        }
        act(() => updateKit(DEVICE_ID, { patterns: [first, { ...first, id: 'B1', name: 'Pattern B1' }] }));
        fireEvent.click(kitsKey());
        fireEvent.keyDown(screen.getByRole('button', { name: /, choose pattern$/ }), { key: 'Enter' });

        pressEscape(screen.getByRole('menuitemradio', { name: 'Pattern B1' }));

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(search()).toBeInTheDocument();
        expect(closeWindow).not.toHaveBeenCalled();
    });

    it('lets a percent box being typed in take Escape first', () => {
        renderPanel();
        fireEvent.click(kitsKey());
        const amount = screen.getByRole('spinbutton', { name: 'Pattern groove amount' });
        fireEvent.change(amount, { target: { value: '25' } });

        pressEscape(amount);

        expect(amount).toHaveValue('100%');
        expect(search()).toBeInTheDocument();

        pressEscape(amount);

        expect(search()).not.toBeInTheDocument();
        expect(closeWindow).not.toHaveBeenCalled();
    });

    it('lets a knob that is explaining itself take Escape first', () => {
        renderPanel();
        fireEvent.click(kitsKey());
        const crunch = knob('Crunch');
        act(() => crunch.focus());

        pressEscape(crunch);

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(search()).toBeInTheDocument();
        expect(closeWindow).not.toHaveBeenCalled();
    });

    it('keeps the list and the window while a knob is being dragged', () => {
        renderPanel();
        fireEvent.click(kitsKey());
        const hit = knob('Hit');
        fireEvent.pointerDown(hit, { button: 0, pointerId: 1, clientY: 100 });

        pressEscape(hit);

        expect(search()).toBeInTheDocument();
        expect(closeWindow).not.toHaveBeenCalled();
    });

    it('keeps the list open while another drag holds Escape', () => {
        renderPanel();
        fireEvent.click(kitsKey());
        const endDrag = beginDragGesture();

        pressEscape(kitsKey());
        endDrag();

        expect(search()).toBeInTheDocument();
    });

    it('takes the focus to the search field when opened from the keyboard', () => {
        renderPanel();
        kitsKey().focus();

        fireEvent.click(kitsKey(), { detail: 0 });

        expect(search()).toHaveFocus();
    });

    it('leaves the focus on the Kits key when opened by mouse', () => {
        renderPanel();
        kitsKey().focus();

        fireEvent.click(kitsKey(), { detail: 1 });

        expect(search()).toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('closes on Escape in a kit with no pads, and says where to get one', () => {
        renderPanelWithoutPads();
        expect(screen.getByText('Choose one from Kits to get playing.')).toBeInTheDocument();
        fireEvent.click(kitsKey());
        const field = screen.getByRole('textbox', { name: 'Search Toaster kits' });

        expect(pressEscape(field)).toBe(false);

        expect(search()).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('keeps the header, the list and the focus when a kit gives a panel without pads its pads', () => {
        renderPanelWithoutPads();
        fireEvent.click(kitsKey(), { detail: 1 });
        const key = kitsKey();
        const row = screen.getByRole('button', { name: 'Load kit Rye 909' });
        row.focus();

        act(() => updateKit(DEVICE_ID, { pads: createDefaultKit().pads }));

        expect(screen.getByTestId('toaster-pad-0')).toBeInTheDocument();
        expect(kitsKey()).toBe(key);
        expect(screen.getByRole('button', { name: 'Load kit Rye 909' })).toBe(row);
        expect(row).toHaveFocus();
    });

    it('draws an unchosen kit in the label colour and the chosen one in the choice colour', () => {
        renderPanel();
        // The kit a device starts with is none of the factory kits, so one is chosen here.
        act(() => updateKit(DEVICE_ID, { name: 'Rye 909' }));
        fireEvent.click(kitsKey());

        const rows = screen.getAllByRole('button', { name: /^Load kit / });
        const others = rows.filter((row) => row.getAttribute('aria-label') !== 'Load kit Rye 909');

        expect(others).toHaveLength(rows.length - 1);
        for (const row of others) {
            expect(row).toHaveClass('text-text-secondary');
        }
        for (const row of rows.filter((candidate) => !others.includes(candidate))) {
            expect(row).not.toHaveClass('text-text-secondary');
            expect(row).toHaveClass('text-choice');
        }
    });

    it('describes a kit with the category as a person writes it', () => {
        renderPanel();
        fireEvent.click(kitsKey());

        expect(screen.getByRole('button', { name: 'Load kit Blank Flour' })).toHaveAccessibleDescription(/^Starter: /);
        expect(screen.getByRole('button', { name: 'Load kit Crusty Lo-Fi' })).toHaveAccessibleDescription(/^Lo-fi: /);
    });

    it('gives the groove amount box an edge in forced colours', () => {
        renderPanel();

        expect(screen.getByRole('spinbutton', { name: 'Pattern groove amount' })).toHaveClass(
            ...FORCED_EDGE_CLASS_NAME.split(' ')
        );
    });
});
