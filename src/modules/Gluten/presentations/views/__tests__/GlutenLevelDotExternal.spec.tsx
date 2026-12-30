import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addGlutenDevice, closeGlutenProject, openGlutenProject } from '../../../__tests__/glutenPanelProject';
import { updateGlutenMeters } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

beforeEach(async () => {
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('the level dot with an outside signal on the detector', () => {
    it('is hidden while Ext SC is on and comes back when it is off', async () => {
        addGlutenDevice({ threshold: -30 });
        const { container } = render(<GlutenPanel deviceId="a" />);
        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Sidechain' }));
        const dot = () => container.querySelector('[data-slot="curve-level"]');
        const externalKey = screen.getByRole('button', { name: 'Ext SC' });

        act(() => updateGlutenMeters('a', { grDb: -6, inputDb: -12, outputDb: -18 }));
        expect(dot()).not.toBeNull();

        await act(async () => {
            fireEvent.click(externalKey);
        });

        expect(externalKey).toHaveAttribute('aria-pressed', 'true');
        expect(dot()).toBeNull();
        expect(container.querySelector('[data-slot="curve-line"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="curve-threshold"]')).not.toBeNull();

        await act(async () => {
            fireEvent.click(externalKey);
        });

        expect(externalKey).toHaveAttribute('aria-pressed', 'false');
        expect(dot()).not.toBeNull();
    });
});
