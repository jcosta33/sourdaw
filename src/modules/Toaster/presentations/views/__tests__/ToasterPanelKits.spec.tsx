import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const DEVICE_ID = 'toaster-kits-1';

function renderPanel(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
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

describe('Toaster kit list', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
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
    ])('closes on Escape from $from, marks it handled and focuses the Kits key', ({ target }) => {
        renderPanel();
        fireEvent.click(kitsKey());

        const unhandled = fireEvent.keyDown(target(), { key: 'Escape' });

        expect(unhandled).toBe(false);
        expect(search()).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('leaves Escape on the Kits key to the window while the list is closed', () => {
        renderPanel();

        expect(fireEvent.keyDown(kitsKey(), { key: 'Escape' })).toBe(true);
    });

    it('closes on Escape in a kit with no pads, and says where to get one', () => {
        renderPanelWithoutPads();
        expect(screen.getByText('Choose one from Kits to get playing.')).toBeInTheDocument();
        fireEvent.click(kitsKey());
        const field = screen.getByRole('textbox', { name: 'Search Toaster kits' });

        expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);

        expect(search()).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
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

    it('labels a kit row with the category as a person writes it', () => {
        renderPanel();
        fireEvent.click(kitsKey());

        expect(screen.getByRole('button', { name: 'Load kit Blank Flour' })).toHaveTextContent('Starter');
        expect(screen.getByRole('button', { name: 'Load kit Crusty Lo-Fi' })).toHaveTextContent('Lo-fi');
    });

    it('gives the groove amount box an edge in forced colours', () => {
        renderPanel();

        expect(screen.getByRole('spinbutton', { name: 'Pattern groove amount' })).toHaveClass(
            ...FORCED_EDGE_CLASS_NAME.split(' ')
        );
    });
});
