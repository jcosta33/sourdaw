import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const DEVICE_ID = 'toaster-row-name-1';

function reset(): void {
    toasterStore.set({});
    resetToasterDeviceLifecycleState();
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
}

describe('Toaster panel pattern row names', () => {
    beforeEach(reset);

    afterEach(() => {
        cleanup();
        reset();
    });

    it("chooses the row's pad for the whole panel", () => {
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        const name = toasterStore.value?.[DEVICE_ID]?.kit.pads[2]?.name ?? '';
        const rows = screen.getByRole('region', { name: 'Pattern steps' });
        const rowName = [...rows.querySelectorAll<HTMLButtonElement>('button[data-row-name]')][2]!;

        fireEvent.click(rowName);

        expect(rowName).toHaveTextContent(name);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(2);
        expect(rowName).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('toaster-pad-2')).toHaveAttribute('aria-pressed', 'true');
    });
});
