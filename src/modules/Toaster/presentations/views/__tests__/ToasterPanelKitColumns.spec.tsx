import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

// A list longer than the factory's, with kits of a category no family knows and one without any.
vi.mock('../../../useCases/getToasterPresetSummaries', () => {
    const categories = ['house', 'vaporwave', 'glitch', undefined];
    return {
        getToasterPresetSummaries: () =>
            Array.from({ length: 24 }, (_, index) => {
                const category = categories[index % categories.length];
                return {
                    id: `kit-${index}`,
                    name: `Kit ${index}`,
                    description: index === 1 ? 'The only skippy one' : 'A kit',
                    tags: category === undefined ? ['toaster'] : ['toaster', category],
                };
            }),
    };
});

const DEVICE_ID = 'toaster-kit-columns-1';

const rows = (): HTMLElement[] => screen.getAllByRole('button', { name: /^Load kit / });
const tray = (name: string): string[] =>
    within(screen.getByRole('group', { name }))
        .queryAllByRole('button')
        .map((row) => row.textContent);

function openList(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    fireEvent.click(screen.getByRole('button', { name: 'Kits' }));
}

describe('Toaster kit list columns', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('puts a kit of an unknown category, or of none, in the last tray, after those it knows', () => {
        openList();

        expect(rows()).toHaveLength(24);
        expect(tray('Club')).toEqual(['Kit 0', 'Kit 4', 'Kit 8', 'Kit 12', 'Kit 16', 'Kit 20']);
        const known = [2, 6, 10, 14, 18, 22];
        const unknown = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23];
        expect(tray('Texture')).toEqual([...known, ...unknown].map((index) => `Kit ${index}`));
    });

    it('still finds a kit of an unknown category, in the same tray', () => {
        openList();

        fireEvent.change(screen.getByRole('textbox', { name: 'Search Toaster kits' }), { target: { value: 'skippy' } });

        expect(rows()).toHaveLength(1);
        expect(tray('Texture')).toEqual(['Kit 1']);
    });
});
