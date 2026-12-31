import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ChordTrackMenu, type ChordTrackMenuProps } from '../ChordTrackMenu';

const emptySpot: ChordTrackMenuProps['contextMenu'] = { kind: 'empty', x: 10, y: 10, beat: 2 };

const chordSpot: ChordTrackMenuProps['contextMenu'] = {
    kind: 'chord',
    x: 10,
    y: 10,
    event: { id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' },
};

const renderMenu = (contextMenu: ChordTrackMenuProps['contextMenu'], enabled = false) =>
    render(
        <ChordTrackMenu
            contextMenu={contextMenu}
            pending={false}
            useFlats={false}
            enabled={enabled}
            eventCount={1}
            menuRef={{ current: null }}
            onFocusLeave={vi.fn()}
            onKeyDown={vi.fn()}
            onAddAtBeat={vi.fn()}
            onPickQuality={vi.fn()}
            onPickRoot={vi.fn()}
            onDeleteChord={vi.fn()}
            onToggleEnabled={vi.fn()}
            onClear={vi.fn()}
        />
    );

describe('ChordTrackMenu row tones', () => {
    it.each([
        [true, 'text-text-primary', 'text-text-secondary'],
        [false, 'text-text-secondary', 'text-text-primary'],
    ])('writes Harmonic Following when checked is %s in %s', (enabled, tone, otherTone) => {
        renderMenu(emptySpot, enabled);

        const following = screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' });

        expect(following).toHaveClass(tone);
        expect(following).not.toHaveClass(otherTone);
    });

    it('writes the other track rows quietly until they are acted on', () => {
        renderMenu(emptySpot);

        for (const name of ['Add C', 'Clear All Chords']) {
            expect(screen.getByRole('menuitem', { name })).toHaveClass(
                'text-text-secondary',
                'focus-visible:text-text-primary'
            );
        }
    });

    it('keeps the Delete Chord row destructive', () => {
        renderMenu(chordSpot);

        const remove = screen.getByRole('menuitem', { name: 'Delete Chord' });

        expect(remove).toHaveClass('text-destructive');
        expect(remove).not.toHaveClass('text-text-secondary', 'focus-visible:text-text-primary');
    });
});
