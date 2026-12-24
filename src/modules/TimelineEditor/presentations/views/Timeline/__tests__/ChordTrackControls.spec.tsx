import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ChordTrackControls } from '../chordTrack/ChordTrackControls';

const controls = (
    eventCount: number,
    enabled = false,
    onToggleEnabled: () => void = vi.fn(),
    showAddMenu = false
): ReactElement => (
    <ChordTrackControls
        enabled={enabled}
        eventCount={eventCount}
        pending={false}
        showAddMenu={showAddMenu}
        addRef={createRef<HTMLDivElement>()}
        pickerOpenerRef={createRef<HTMLElement>()}
        onToggleEnabled={onToggleEnabled}
        onOpenAddMenu={vi.fn()}
        onCloseAddMenu={vi.fn()}
        onQuickAdd={vi.fn()}
        onClear={vi.fn()}
    />
);

function getOptionsKey(enabled: boolean): HTMLElement {
    const name = enabled ? 'Chord track options: harmonic following is on' : 'Chord track options';
    return screen.getByRole('button', { name });
}

function openOptions(enabled = false): void {
    fireEvent.keyDown(getOptionsKey(enabled), { key: 'Enter' });
}

describe('ChordTrackControls', () => {
    it('stays out of the lane flow with the same child count with 0 and 1 chords', () => {
        const empty = render(controls(0)).container.firstElementChild!;
        const filled = render(controls(1)).container.firstElementChild!;

        expect(empty.children).toHaveLength(filled.children.length);
        expect(empty).toHaveClass('absolute');
        expect(filled).toHaveClass('absolute');
    });

    it.each([true, false])('shows the harmonic following check item as %s', (enabled) => {
        render(controls(0, enabled));
        openOptions(enabled);

        expect(screen.getByRole('menuitemcheckbox', { name: 'Harmonic following' })).toHaveAttribute(
            'aria-checked',
            String(enabled)
        );
    });

    it('insets the plain options to the left edge of the check item', () => {
        render(controls(1));
        openOptions();

        const items = [screen.getByRole('menuitemcheckbox'), ...screen.getAllByRole('menuitem')];
        expect(items).toHaveLength(3);
        for (const item of items) {
            expect(item).toHaveClass('pl-8');
        }
    });

    it('draws the key as on, with the lamp line, while harmonic following is on', () => {
        render(controls(0, true));

        expect(getOptionsKey(true)).toHaveClass('daw-key-on', 'daw-lamp-line');
    });

    it('draws the key as idle, with no lamp line, while harmonic following is off', () => {
        render(controls(0, false));

        expect(getOptionsKey(false)).not.toHaveClass('daw-key-on');
        expect(getOptionsKey(false)).not.toHaveClass('daw-lamp-line');
    });

    it('keeps the focus out of an open picker when the options menu closes by Escape', async () => {
        render(controls(0, false, vi.fn(), true));
        openOptions();

        fireEvent.keyDown(screen.getByRole('menu', { name: 'Chord track options' }), { key: 'Escape' });

        await waitFor(() => expect(getOptionsKey(false)).toHaveFocus());
    });

    it('runs the toggle from the harmonic following check item', () => {
        const onToggleEnabled = vi.fn();
        render(controls(0, false, onToggleEnabled));
        openOptions();

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Harmonic following' }));

        expect(onToggleEnabled).toHaveBeenCalledOnce();
    });
});
