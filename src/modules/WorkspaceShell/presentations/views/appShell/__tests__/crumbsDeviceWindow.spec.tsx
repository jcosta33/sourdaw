import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ActiveDeviceEditor } from '../deviceEditors';

function openWindow(): ReturnType<typeof within> {
    render(
        <ActiveDeviceEditor
            panel={{ kind: 'sampler', deviceId: 'crumbs-window-device', trackId: null }}
            onClose={vi.fn<() => void>()}
        />
    );
    return within(screen.getByRole('dialog', { name: 'Crumbs' }));
}

describe('the Crumbs device window', () => {
    it('draws the sample name box and the mode tabs in its title row, with no second copy below it', () => {
        const editor = openWindow();
        const preset = within(editor.getByTestId('floating-device-panel-preset-scroller'));
        const actions = within(editor.getByTestId('floating-device-panel-actions-scroller'));

        expect(preset.getByText('No sample')).toBeVisible();
        expect(preset.queryByRole('button')).toBeNull();
        expect(actions.getByRole('tablist', { name: 'Sampler mode' })).toBeVisible();
        expect(editor.getAllByRole('tablist', { name: 'Sampler mode' })).toHaveLength(1);
        expect(editor.getAllByText('No sample')).toHaveLength(1);
    });

    it('takes a file dragged over its title row', () => {
        const editor = openWindow();
        const name = editor.getByText('No sample');

        fireEvent.dragOver(name, { dataTransfer: { dropEffect: 'none' } });
        expect(editor.getByText('Drop sample here')).toBeVisible();

        const handled = !fireEvent.drop(name, { dataTransfer: { files: [] } });

        expect(handled).toBe(true);
        expect(editor.queryByText('Drop sample here')).toBeNull();
    });
});
