import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { BounceOptionsDialog } from '../BounceOptionsDialog';

const track = { name: 'Guitar' };

const DEFAULT_OPTIONS = {
    includeInserts: true,
    includeSends: false,
    includeAutomation: true,
    normalization: 'protection',
    tailHandling: 'auto',
    destination: 'new-track',
};

function renderDialog() {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn();
    const view = render(<BounceOptionsDialog track={track} open onOpenChange={onOpenChange} onConfirm={onConfirm} />);
    return { onOpenChange, onConfirm, view };
}

function confirm() {
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
}

function checkedRadio(groupName: string) {
    return within(screen.getByRole('radiogroup', { name: groupName })).getByRole('radio', { checked: true });
}

/** Presses an arrow on the chosen key, as a held key does: the choice follows focus before the release. */
async function pressArrow(groupName: string, key: string) {
    const from = checkedRadio(groupName);
    act(() => from.focus());
    fireEvent.keyDown(from, { key });
    await waitFor(() => {
        expect(checkedRadio(groupName)).not.toBe(from);
        expect(checkedRadio(groupName)).toHaveFocus();
    });
    fireEvent.keyUp(checkedRadio(groupName), { key });
}

describe('BounceOptionsDialog', () => {
    it('is named by its title and described by its caption', () => {
        renderDialog();

        const dialog = screen.getByRole('dialog');

        expect(dialog).toHaveAccessibleName('Bounce Guitar');
        expect(dialog).toHaveAccessibleDescription('Render this track to a high-quality audio clip.');
    });

    it('draws the title light at 20px and the caption at 11px', () => {
        renderDialog();

        const title = screen.getByRole('heading', { name: 'Bounce Guitar' });
        const description = screen.getByText('Render this track to a high-quality audio clip.');

        expect(title).toHaveClass('text-xl', 'leading-[26px]', 'font-light');
        expect(title).not.toHaveClass('font-semibold');
        expect(description).toHaveClass('text-caption', 'leading-[15px]', 'text-text-tertiary');
    });

    it.each([
        { group: 'Normalization', choice: 'Off', field: 'normalization', value: 'off' },
        { group: 'Normalization', choice: 'Full Normalize', field: 'normalization', value: 'full' },
        { group: 'Tail Handling', choice: 'Fixed (5s)', field: 'tailHandling', value: 'manual' },
        { group: 'Tail Handling', choice: 'None (Strict)', field: 'tailHandling', value: 'off' },
        { group: 'Destination', choice: 'Replace', field: 'destination', value: 'replace' },
    ])('renders with $field $value after a click on $choice', ({ group, choice, field, value }) => {
        const { onConfirm } = renderDialog();

        fireEvent.click(within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name: choice }));
        confirm();

        expect(onConfirm).toHaveBeenCalledWith({ ...DEFAULT_OPTIONS, [field]: value });
    });

    it.each([
        { group: 'Destination', keys: ['ArrowRight'], choice: 'Replace', field: 'destination', value: 'replace' },
        {
            group: 'Destination',
            keys: ['ArrowRight', 'ArrowLeft'],
            choice: 'New Track',
            field: 'destination',
            value: 'new-track',
        },
        { group: 'Normalization', keys: ['ArrowLeft'], choice: 'Off', field: 'normalization', value: 'off' },
        {
            group: 'Normalization',
            keys: ['ArrowRight'],
            choice: 'Full Normalize',
            field: 'normalization',
            value: 'full',
        },
        {
            group: 'Normalization',
            keys: ['ArrowRight', 'ArrowLeft'],
            choice: 'Peak Protection',
            field: 'normalization',
            value: 'protection',
        },
        { group: 'Tail Handling', keys: ['ArrowDown'], choice: 'Fixed (5s)', field: 'tailHandling', value: 'manual' },
        { group: 'Tail Handling', keys: ['ArrowUp'], choice: 'None (Strict)', field: 'tailHandling', value: 'off' },
        {
            group: 'Tail Handling',
            keys: ['ArrowRight', 'ArrowLeft'],
            choice: 'Auto (Detect)',
            field: 'tailHandling',
            value: 'auto',
        },
    ])('moves $group to $choice with $keys and renders it', async ({ group, keys, choice, field, value }) => {
        const { onConfirm } = renderDialog();

        for (const key of keys) {
            await pressArrow(group, key);
        }
        expect(checkedRadio(group)).toHaveAccessibleName(choice);
        confirm();

        expect(onConfirm).toHaveBeenCalledWith({ ...DEFAULT_OPTIONS, [field]: value });
    });

    it('keeps the choice when the chosen key is clicked again', () => {
        const { onConfirm } = renderDialog();

        fireEvent.click(checkedRadio('Normalization'));
        fireEvent.click(checkedRadio('Tail Handling'));
        confirm();

        expect(onConfirm).toHaveBeenCalledWith(DEFAULT_OPTIONS);
    });

    it.each([
        { name: /^Include Inserts/, field: 'includeInserts', value: false },
        { name: /^Include Sends/, field: 'includeSends', value: true },
        { name: /^Include Automation/, field: 'includeAutomation', value: false },
    ])('renders with $field $value after its box is toggled', ({ name, field, value }) => {
        const { onConfirm } = renderDialog();

        fireEvent.click(screen.getByRole('checkbox', { name }));
        confirm();

        expect(onConfirm).toHaveBeenCalledWith({ ...DEFAULT_OPTIONS, [field]: value });
    });

    it('marks the chosen destination checked, and describes the group by its caption', () => {
        renderDialog();
        const group = screen.getByRole('radiogroup', { name: 'Destination' });
        const newTrack = within(group).getByRole('radio', { name: 'New Track' });
        const replace = within(group).getByRole('radio', { name: 'Replace' });

        expect(newTrack).toBeChecked();
        expect(replace).not.toBeChecked();
        expect(group).toHaveAccessibleDescription('Create a fresh audio track');

        fireEvent.click(replace);

        expect(newTrack).not.toBeChecked();
        expect(replace).toBeChecked();
        expect(group).toHaveAccessibleDescription('In-place replacement');
    });

    it('opens with focus on the chosen destination and enters each group on its chosen key', async () => {
        renderDialog();

        await waitFor(() => expect(checkedRadio('Destination')).toHaveFocus());

        for (const name of ['Normalization', 'Tail Handling', 'Destination']) {
            act(() => screen.getByRole('radiogroup', { name }).focus());
            expect(checkedRadio(name)).toHaveFocus();
        }
    });

    it.each([
        {
            route: 'Cancel',
            dismiss: () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })),
        },
        {
            route: 'the close button',
            dismiss: () => fireEvent.click(screen.getByRole('button', { name: 'Close' })),
        },
        {
            route: 'Escape',
            dismiss: () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }),
        },
    ])('closes without rendering on $route', ({ dismiss }) => {
        const { onConfirm, onOpenChange } = renderDialog();

        dismiss();

        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(onConfirm).not.toHaveBeenCalled();
    });

    it('keeps the choices while the same dialog is closed and opened again', () => {
        const { onConfirm, onOpenChange, view } = renderDialog();
        fireEvent.click(screen.getByRole('radio', { name: 'Full Normalize' }));

        for (const open of [false, true]) {
            view.rerender(
                <BounceOptionsDialog track={track} open={open} onOpenChange={onOpenChange} onConfirm={onConfirm} />
            );
        }

        expect(screen.getByRole('radio', { name: 'Full Normalize' })).toBeChecked();
    });
});
