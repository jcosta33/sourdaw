import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

// A list longer than the factory's, so the rows of a column cannot be a number written for that one.
vi.mock('../../../useCases/getToasterPresetSummaries', () => ({
    getToasterPresetSummaries: () =>
        Array.from({ length: 24 }, (_, index) => ({
            id: `kit-${index}`,
            name: `Kit ${index}`,
            description: index === 0 ? 'The only skippy one' : 'A kit',
            tags: ['toaster', 'house'],
        })),
}));

const DEVICE_ID = 'toaster-kit-columns-1';

const rows = (): HTMLElement[] => screen.getAllByRole('button', { name: /^Load kit / });
const columns = (): Array<HTMLElement | null> => [...new Set(rows().map((row) => row.parentElement))];
const rowsPerColumn = (): string | undefined => columns()[0]?.parentElement?.style.getPropertyValue('--kit-rows');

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

    it('takes the rows of a column from the number of kits, and hands that number to the grid', () => {
        openList();

        expect(columns().map((column) => column?.childElementCount)).toEqual([12, 12]);
        expect(rowsPerColumn()).toBe('12');
        for (const column of columns()) {
            expect(column).toHaveClass('@min-[440px]:grid-rows-[repeat(var(--kit-rows),minmax(32px,1fr))]');
        }
    });

    it('keeps the rows of a full list when a search finds few kits', () => {
        openList();

        fireEvent.change(screen.getByRole('textbox', { name: 'Search Toaster kits' }), { target: { value: 'skippy' } });

        expect(rows()).toHaveLength(1);
        expect(rowsPerColumn()).toBe('12');
    });
});
