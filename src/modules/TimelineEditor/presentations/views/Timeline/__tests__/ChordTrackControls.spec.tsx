import { fireEvent, render, screen } from '@testing-library/react';
import { createRef, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ChordTrackControls } from '../chordTrack/ChordTrackControls';

const controls = (eventCount: number, enabled = false, onToggleEnabled: () => void = vi.fn()): ReactElement => (
    <ChordTrackControls
        enabled={enabled}
        eventCount={eventCount}
        pending={false}
        showAddMenu={false}
        addRef={createRef<HTMLDivElement>()}
        onToggleEnabled={onToggleEnabled}
        onOpenAddMenu={vi.fn()}
        onQuickAdd={vi.fn()}
        onClear={vi.fn()}
    />
);

function openOptions(): void {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Chord track options' }), { key: 'Enter' });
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
        openOptions();

        expect(screen.getByRole('menuitemcheckbox', { name: 'Harmonic following' })).toHaveAttribute(
            'aria-checked',
            String(enabled)
        );
    });

    it('runs the toggle from the harmonic following check item', () => {
        const onToggleEnabled = vi.fn();
        render(controls(0, false, onToggleEnabled));
        openOptions();

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Harmonic following' }));

        expect(onToggleEnabled).toHaveBeenCalledOnce();
    });
});
