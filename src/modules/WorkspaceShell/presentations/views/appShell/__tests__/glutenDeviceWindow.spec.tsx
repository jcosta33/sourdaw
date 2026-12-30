import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ActiveDeviceEditor } from '../deviceEditors';

function openWindow(): { onClose: () => void; window: ReturnType<typeof within> } {
    const onClose = vi.fn<() => void>();
    render(
        <ActiveDeviceEditor
            panel={{ kind: 'gluten', deviceId: 'gluten-window-device', trackId: null }}
            onClose={onClose}
        />
    );
    return { onClose, window: within(screen.getByRole('dialog', { name: 'Gluten' })) };
}

const pressEscape = (): void => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
};

describe('the Gluten device window', () => {
    it('draws the preset slot and the Presets key in its title row', () => {
        const { window } = openWindow();

        const presetSlot = within(window.getByTestId('floating-device-panel-preset-scroller'));
        expect(presetSlot.getByRole('button', { name: 'Previous preset' })).toBeVisible();
        const announced = presetSlot.getByRole('group', { name: 'Preset' }).querySelectorAll('[aria-live]');
        expect(announced).toHaveLength(1);
        expect(announced[0]).toHaveTextContent('Init');
        expect(presetSlot.getByRole('button', { name: 'Next preset' })).toBeVisible();
        expect(presetSlot.getByRole('button', { name: 'Presets' })).toBeVisible();
    });

    it('draws Delta and Match as switches in the title row, with no second copy below it', () => {
        const { window } = openWindow();
        const actions = within(window.getByTestId('floating-device-panel-actions-scroller'));
        fireEvent.click(window.getByRole('tab', { name: 'Advanced' }));

        for (const name of ['Delta', 'Match']) {
            expect(actions.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
            expect(window.getAllByRole('button', { name })).toHaveLength(1);
        }
    });

    it('stands the tab row outside the scrolling body, still naming and named by its panel', () => {
        const { window } = openWindow();
        const body = window.getByTestId('floating-device-panel-body');
        const tabList = window.getByRole('tablist', { name: 'Gluten editor sections' });
        expect(window.getByTestId('floating-device-panel-tabs')).toContainElement(tabList);
        expect(body).not.toContainElement(tabList);

        fireEvent.click(window.getByRole('tab', { name: 'Advanced' }));

        const tab = window.getByRole('tab', { name: 'Advanced' });
        const tabPanel = window.getByRole('tabpanel', { name: 'Advanced' });
        expect(body).toContainElement(tabPanel);
        expect(tab).toHaveAttribute('aria-controls', tabPanel.id);
        expect(tabPanel).toHaveAttribute('aria-labelledby', tab.id);
    });

    it('takes focus into the preset list and gives it back, closing the list before the window', async () => {
        const { onClose, window } = openWindow();
        const presets = window.getByRole('button', { name: 'Presets' });
        presets.focus();

        fireEvent.click(presets);
        const search = screen.getByRole('searchbox', { name: 'Search Gluten presets' });
        await waitFor(() => expect(search).toHaveFocus());

        pressEscape();

        await waitFor(() => expect(presets).toHaveFocus());
        expect(screen.queryByRole('searchbox', { name: 'Search Gluten presets' })).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        expect(onClose).toHaveBeenCalledOnce();
    });

    it('spends one Escape each on the preset search, the list and the window', async () => {
        const { onClose, window } = openWindow();
        const presets = window.getByRole('button', { name: 'Presets' });
        presets.focus();
        fireEvent.click(presets);
        const search = screen.getByRole('searchbox', { name: 'Search Gluten presets' });
        await waitFor(() => expect(search).toHaveFocus());
        fireEvent.change(search, { target: { value: 'opto' } });

        pressEscape();

        expect(search).toHaveValue('');
        expect(screen.getByRole('dialog', { name: 'Gluten presets' })).toBeVisible();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        await waitFor(() => expect(presets).toHaveFocus());
        expect(screen.queryByRole('dialog', { name: 'Gluten presets' })).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        expect(onClose).toHaveBeenCalledOnce();
    });

    it('keeps the list open through the repeats of a held Escape', async () => {
        const { onClose, window } = openWindow();
        fireEvent.click(window.getByRole('button', { name: 'Presets' }));
        const search = screen.getByRole('searchbox', { name: 'Search Gluten presets' });
        await waitFor(() => expect(search).toHaveFocus());
        fireEvent.change(search, { target: { value: 'opto' } });

        pressEscape();
        fireEvent.keyDown(search, { key: 'Escape', code: 'Escape', repeat: true });

        expect(search).toHaveValue('');
        expect(screen.getByRole('dialog', { name: 'Gluten presets' })).toBeVisible();

        pressEscape();

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gluten presets' })).toBeNull());
        expect(onClose).not.toHaveBeenCalled();
    });
});
