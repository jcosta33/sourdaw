import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';

import { type Track } from '../../../../models/TrackViewTypes';
import { SendsSection } from '../SendsSection';

const mocks = vi.hoisted((): { tracks: Track[] } => ({ tracks: [] }));

vi.mock('../../../hooks/useTracks', () => ({
    useTracks: () => ({ tracks: mocks.tracks, selectedTrackId: null }),
}));

describe('SendsSection when a send goes while its menu is open', () => {
    it('closes the menu, and does not bring it back with the send', () => {
        mocks.tracks = [createTrack({ id: 'bus-1', name: 'Reverb', kind: 'bus' })];
        const track = createTrack({ id: 'track-1', name: 'Vox', kind: 'audio' });
        const sending = { ...track, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] };
        const view = render(<SendsSection track={sending} />);
        fireEvent.contextMenu(screen.getByRole('slider', { name: 'Send to Reverb' }));
        expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toBeInTheDocument();

        view.rerender(<SendsSection track={track} />);
        view.rerender(<SendsSection track={sending} />);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
});

describe('SendsSection double click on a send’s level', () => {
    const doubleClickLevel = (modifiers: MouseEventInit): void => {
        mocks.tracks = [createTrack({ id: 'bus-1', name: 'Reverb', kind: 'bus' })];
        const track = createTrack({ id: 'track-1', name: 'Vox', kind: 'audio' });
        render(<SendsSection track={{ ...track, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);
        fireEvent.doubleClick(screen.getByText('−6.0'), modifiers);
    };

    it.each([{ metaKey: true }, { ctrlKey: true }])('opens no typed box with %o held', (modifiers) => {
        doubleClickLevel(modifiers);

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('opens the typed box on the level when no modifier is held', () => {
        doubleClickLevel({});

        expect(screen.getByRole('textbox')).toHaveValue('−6.0');
    });
});
