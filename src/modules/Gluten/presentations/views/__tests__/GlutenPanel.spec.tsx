import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenPanel } from '../GlutenPanel';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) => defaultValue),
}));
vi.mock('../../../useCases/glutenParamBridge/setGlutenParamWithAudio', () => ({
    setGlutenParamWithAudio: vi.fn(),
}));

// deviceId is a required prop on GlutenPanel — render with a real one.
const DEVICE_ID = 'gluten-test-device';

describe('GlutenPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        glutenStore.set({});
    });

    it('opens on Dynamics with the complete editor navigation', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const sections = within(screen.getByRole('group', { name: 'Gluten editor sections' }));
        expect(sections.getByRole('button', { name: 'Dynamics' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Attack' })).toBeVisible();
    });

    it('should expose the supported oversampling factors and not the invalid factor 3', () => {
        // Fix 3 — the OS control is now a discrete toggle over {1×, 2×, 4×}; the
        // step-1 knob that could select 3 is gone.
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
        expect(screen.getByRole('button', { name: '1×' })).toBeVisible();
        expect(screen.getByRole('button', { name: '2×' })).toBeVisible();
        expect(screen.getByRole('button', { name: '4×' })).toBeVisible();
        expect(screen.queryByRole('button', { name: '3×' })).toBeNull();
    });

    it('should give the GR meter a per-instance accessible label derived from the patch name', () => {
        // The panel must pass a `label` to GrMeter so every open Gluten panel's
        // meter is distinguishable, rather than all sharing the default
        // 'Gain reduction meter'. The default patch is named 'Init'.
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const meter = screen.getByLabelText('Init gain reduction meter');
        expect(meter.getAttribute('role')).toBe('meter');
    });

    it('keeps threshold keyboard-operable inside the named workspace', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const region = screen.getByRole('region', { name: 'Gluten workspace' });
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        expect(region).toContainElement(threshold);
        const value = Number(threshold.getAttribute('aria-valuenow'));
        fireEvent.keyDown(threshold, { key: 'ArrowUp' });
        expect(setGlutenParamWithAudio).toHaveBeenCalledWith(DEVICE_ID, 'threshold', value + 0.5, false);
    });

    it('reveals the selected task again when it has been scrolled out of view', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const sidechain = screen.getByRole('button', { name: 'Sidechain' });
        fireEvent.click(sidechain);
        const task = screen.getByRole('region', { name: 'Sidechain' });
        workspace.scrollTop = 30;
        vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
        vi.spyOn(task, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 350, 300, 400));

        fireEvent.click(sidechain);

        expect(sidechain).toHaveAttribute('aria-pressed', 'true');
        expect(workspace.scrollTop).toBe(280);
    });

    it('exposes primary topology as a named group of controls with the current selection', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const topology = within(screen.getByRole('group', { name: 'Primary topology' }));
        expect(topology.getByRole('button', { name: 'VCA' })).toHaveAttribute('aria-pressed', 'true');
        for (const name of ['FET', 'Opto', 'Diode']) {
            expect(topology.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
        }
    });
});
