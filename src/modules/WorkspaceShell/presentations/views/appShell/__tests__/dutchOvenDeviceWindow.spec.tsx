import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ActiveDeviceEditor } from '../deviceEditors';

function openWindow(): ReturnType<typeof within> {
    render(
        <ActiveDeviceEditor
            panel={{ kind: 'proofChamber', deviceId: 'dutch-oven-window-device', trackId: null }}
            onClose={vi.fn<() => void>()}
        />
    );
    return within(screen.getByRole('dialog', { name: 'Dutch Oven' }));
}

describe('the Dutch Oven device window', () => {
    it('draws the preset slot and the Presets key in its title row', () => {
        const deviceWindow = openWindow();

        const presetSlot = within(deviceWindow.getByTestId('floating-device-panel-preset-scroller'));
        expect(presetSlot.getByRole('button', { name: 'Previous preset' })).toBeVisible();
        expect(presetSlot.getByRole('group', { name: 'Preset' })).toHaveTextContent('Custom');
        expect(presetSlot.getByRole('button', { name: 'Next preset' })).toBeVisible();
        expect(presetSlot.getByRole('button', { name: 'Presets' })).toBeVisible();
    });

    it('draws the Reverb and Signal flow tabs in its title row, with no second copy below it', () => {
        const deviceWindow = openWindow();

        const actions = within(deviceWindow.getByTestId('floating-device-panel-actions-scroller'));
        expect(actions.getByRole('tab', { name: 'Reverb' })).toBeVisible();
        expect(actions.getByRole('tab', { name: 'Signal flow' })).toBeVisible();
        expect(deviceWindow.getAllByRole('tablist', { name: 'Dutch Oven sections' })).toHaveLength(1);
    });

    it('draws its mark in the device colour', () => {
        const deviceWindow = openWindow();

        const mark = deviceWindow.getByTestId('floating-device-panel-mark');

        expect(mark.style.backgroundColor).toBe('var(--color-device-dutch-oven)');
    });
});
