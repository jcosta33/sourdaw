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
    useChordTrackController: () => null,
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
    it('is a handle that takes no width, so the timeline starts where the track list ends', () => {
        render(<ArrangeView />);

        // 5px wide, pulled 2px over the list and 3px over the timeline.
        expect(screen.getByRole('separator', { name: 'Resize track list' })).toHaveClass(
            'w-[5px]',
            '-ml-[2px]',
            '-mr-[3px]'
        );
    });
});
