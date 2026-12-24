import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ArrangeView } from '../ArrangeView';

// Only the resize handle is real here: the case is about the room it takes between the two columns.
vi.mock('#/modules/Arrangement/presentations/views', () => ({
    TrackListView: () => null,
    getArrangementBarHeight: () => 0,
    getAdjustmentLayerStripHeight: () => 0,
    BEAT_RULER_HEIGHT: 22,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
}));
vi.mock('#/modules/SessionLauncher/presentations/views', () => ({ SessionView: () => null }));
vi.mock('../ArrangeView/ArrangeTimelineColumn', () => ({ ArrangeTimelineColumn: () => null }));
vi.mock('../ArrangeView/EmptyArrangeOverlay', () => ({ EmptyArrangeOverlay: () => null }));
vi.mock('../ArrangeView/useArrangeViewState', () => ({
    useArrangeViewState: () => ({
        sectionCount: 0,
        adjustmentLayerCount: 0,
        hasChords: false,
        pixelsPerBeat: 12,
        scrollX: 0,
        chordState: null,
    }),
}));
vi.mock('../Timeline/chordTrack/useChordTrackController', () => ({
    useChordTrackController: () => ({ menuOpenerRef: { current: null }, setShowAddMenu: vi.fn() }),
    openChordPicker: vi.fn(),
}));
vi.mock('../ArrangeView/useArrangeViewLayout', () => ({
    useArrangeViewLayout: () => ({
        hasUserTracks: true,
        viewportWidth: 800,
        workspace: { dualViewOpen: false, trackListOpen: true },
    }),
    readArrangeColumnWidths: () => ({
        displayedSessionWidth: 0,
        displayedTrackListWidth: 246,
        trackListValueMin: 120,
    }),
}));

describe('the edge between the track list and the timeline', () => {
    it('is a handle that takes no width and lies over the track list alone, clear of bar 1', () => {
        render(<ArrangeView />);

        const handle = screen.getByRole('separator', { name: 'Resize track list' });
        // 4px wide and pulled 4px back, so it ends where the timeline starts.
        expect(handle).toHaveClass('w-[4px]', '-ml-[4px]');
        expect(handle.className).not.toMatch(/(^|\s)-?mr-/);
    });
});
