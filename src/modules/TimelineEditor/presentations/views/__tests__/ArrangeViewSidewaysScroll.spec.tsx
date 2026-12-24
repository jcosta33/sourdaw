import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { timelineViewStore } from '#/modules/Arrangement/stores';

import { ArrangeView } from '../ArrangeView';
import { type ArrangeViewState } from '../ArrangeView/useArrangeViewState';
import { type ChordTrackController } from '../Timeline/chordTrack/useChordTrackController';
import { ChordTimelinePicker } from '../Timeline/ChordTimelinePicker';

const trackListRendered = vi.hoisted(() => vi.fn());

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    TrackListView: ({ onAddChord }: { onAddChord?: (opener: HTMLElement | null) => void }) => {
        trackListRendered();
        return (
            <button type="button" onClick={(event) => onAddChord?.(event.currentTarget)}>
                Add chord
            </button>
        );
    },
    getArrangementBarHeight: () => 0,
    getAdjustmentLayerStripHeight: () => 0,
    BEAT_RULER_HEIGHT: 22,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
}));
vi.mock('#/modules/SessionLauncher/presentations/views', () => ({ SessionView: () => null }));
// The column keeps the real picker, so that "Add chord" is followed to the menu it opens.
vi.mock('../ArrangeView/ArrangeTimelineColumn', () => ({
    ArrangeTimelineColumn: ({
        state,
        chordPicker,
    }: {
        state: ArrangeViewState;
        chordPicker: ChordTrackController;
    }) => (
        <div data-testid="timeline-column" data-scroll-x={state.scrollX}>
            <ChordTimelinePicker controller={chordPicker} />
        </div>
    ),
}));
vi.mock('../../hooks/useTracks', () => {
    const value = { tracks: [{ id: 'track-1', kind: 'audio' }] };
    return { useTracks: () => value };
});
vi.mock('../../hooks/useWorkspaceState', () => {
    const value = { dualViewOpen: false, trackListOpen: true, trackListWidth: 246, sessionViewWidth: 320 };
    return { useWorkspaceState: () => value };
});

const scrollSideways = (scrollX: number): void => {
    const view = timelineViewStore.value!;
    act(() => timelineViewStore.set({ ...view, scrollX }));
};

describe('the arrange view while the timeline scrolls sideways', () => {
    const initialView = timelineViewStore.value!;

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        timelineViewStore.set(initialView);
    });

    it('renders the track list no further while the timeline column follows the scroll', () => {
        render(<ArrangeView />);
        const rendersBeforeScroll = trackListRendered.mock.calls.length;

        scrollSideways(120);
        scrollSideways(240);

        expect(screen.getByTestId('timeline-column')).toHaveAttribute('data-scroll-x', '240');
        expect(trackListRendered).toHaveBeenCalledTimes(rendersBeforeScroll);
    });

    it('opens the chord picker from "Add chord" after a scroll and hands the focus back on close', () => {
        render(<ArrangeView />);
        scrollSideways(120);
        const opener = screen.getByRole('button', { name: 'Add chord' });

        fireEvent.click(opener);
        expect(screen.getByRole('menu')).toBeInTheDocument();
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
    });
});
