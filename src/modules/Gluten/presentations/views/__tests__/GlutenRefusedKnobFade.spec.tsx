import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    addGlutenDevice,
    closeGlutenProject,
    openGlutenProject,
    undoStepCount,
} from '../../../__tests__/glutenPanelProject';
import { GlutenPanel } from '../GlutenPanel';

/** The engine's number for Opto, which takes no ratio or attack. */
const OPTO = 1;

const updateDeviceParam = vi.hoisted(() => vi.fn());

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam,
}));

beforeEach(async () => {
    updateDeviceParam.mockClear();
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

describe('a knob its gate refuses', () => {
    // jsdom applies no stylesheet, so the classes are what say which parts fade.
    it.each([
        ['Ratio', { topology: OPTO }],
        ['Attack', { topology: OPTO }],
        ['SC EQ', { scEqEnabled: 1, scEqGain: 0 }],
    ])('fades the dial of %s alone and takes no key', (name, saved) => {
        addGlutenDevice(saved);
        render(<GlutenPanel deviceId="a" />);
        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: 'Sidechain' }));
        const knob = screen.getByRole('slider', { name });
        updateDeviceParam.mockClear();
        const before = knob.getAttribute('aria-valuenow');

        fireEvent.keyDown(knob, { key: 'ArrowUp' });

        // A write is saved later than these checks run; the value the knob reads changes at once.
        expect(knob).toHaveAttribute('aria-valuenow', before);
        expect(knob).toHaveAttribute('aria-disabled', 'true');
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(undoStepCount()).toBe(0);
        expect(knob).not.toHaveClass('opacity-45');
        expect(knob.querySelector('.opacity-45')).not.toBeNull();
        const texts = [...(knob.parentElement?.querySelectorAll(':scope > span') ?? [])];
        expect(texts).toHaveLength(2);
        for (const text of texts) {
            expect(text).not.toHaveClass('opacity-45');
        }
    });
});
