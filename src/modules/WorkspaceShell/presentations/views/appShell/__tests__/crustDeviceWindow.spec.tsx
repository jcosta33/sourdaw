import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ActiveDeviceEditor } from '../deviceEditors';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
}));

function openWindow(): { onClose: () => void; window: ReturnType<typeof within> } {
    const onClose = vi.fn<() => void>();
    render(
        <ActiveDeviceEditor
            panel={{ kind: 'crust', deviceId: 'crust-window-device', trackId: null }}
            onClose={onClose}
        />
    );
    return { onClose, window: within(screen.getByRole('dialog', { name: 'Crust' })) };
}

const pressEscape = (): void => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
};

describe('the Crust device window', () => {
    it('closes the preset list from one of its rows before the window, and gives focus back', async () => {
        const { onClose, window } = openWindow();
        const presets = window.getByRole('button', { name: 'Presets' });
        presets.focus();
        fireEvent.click(presets);
        const list = screen.getByRole('dialog', { name: 'Crust presets' });
        await waitFor(() =>
            expect(within(list).getByRole('searchbox', { name: 'Search Crust presets' })).toHaveFocus()
        );
        const row = within(list).getByRole('button', { name: 'Punchy Bus' });
        row.focus();
        expect(row).toHaveFocus();

        pressEscape();

        await waitFor(() => expect(presets).toHaveFocus());
        expect(screen.queryByRole('dialog', { name: 'Crust presets' })).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        expect(onClose).toHaveBeenCalledOnce();
    });

    it('spends one Escape each on the preset search, the list and the window', async () => {
        const { onClose, window } = openWindow();
        const presets = window.getByRole('button', { name: 'Presets' });
        presets.focus();
        fireEvent.click(presets);
        const search = screen.getByRole('searchbox', { name: 'Search Crust presets' });
        await waitFor(() => expect(search).toHaveFocus());
        fireEvent.change(search, { target: { value: 'club' } });

        pressEscape();

        expect(search).toHaveValue('');
        expect(screen.getByRole('dialog', { name: 'Crust presets' })).toBeVisible();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        await waitFor(() => expect(presets).toHaveFocus());
        expect(screen.queryByRole('dialog', { name: 'Crust presets' })).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        pressEscape();

        expect(onClose).toHaveBeenCalledOnce();
    });
});
