import { useStore } from '#/infra/store/useStore';
import {
    adjustmentLayerStore,
    defaultTimelineEditingState,
    markerStore,
    timelineEditingStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { getTimelineSurfaceMinimumHeight } from '#/modules/Arrangement/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { getTimelineMinimapDisplayHeight } from '#/utils/TimelineMinimap/timelineMinimapHeight';

import { hasUserArrangeTracks } from '../helpers/hasUserArrangeTracks';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import { getArrangementMinimumHeight } from './arrangementLayout';
import { showsChordRow } from './Timeline/chordTrack/chordTrackModel';
import { getScratchPadRenderedHeight } from './Timeline/scratchPadHeight';

/** A live resize preview wins over the stored minimap height while it lasts. */
function getRenderedMinimapHeight(
    showMinimap: boolean,
    previewHeight: number | null,
    storedHeight: number
): number | null {
    if (!showMinimap) {
        return null;
    }
    return getTimelineMinimapDisplayHeight(previewHeight ?? storedHeight);
}

/**
 * The least height the shell must leave the arrangement, so a crowded bottom
 * dock can never squeeze the lanes below one visible track. Zero where the
 * arrangement is not what the workspace shows. It sums the heights actually
 * rendered: the minimap's live resize preview, and a collapsed scratch pad's
 * header strip.
 */
export const useArrangementMinimumHeight = (): number => {
    const { mode, scratchPadOpen, scratchPadHeight, scratchPadCollapsed, timelineMinimapPreviewHeight } =
        useWorkspaceState();
    const { tracks, selectedTrackId } = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const chordState = useStore(chordTrackStore, { enabled: false, events: [] });
    const adjustmentState = useStore(adjustmentLayerStore, { layers: [] });
    const preferences = useStore(preferencesStore);
    const { sections } = useStore(markerStore, { markers: [], sections: [] });
    const showHiddenTracks = useStore(timelineEditingStore, defaultTimelineEditingState).showHiddenTracks;

    const hasUserTracks = hasUserArrangeTracks(tracks);
    if (mode === 'automation' || !hasUserTracks) {
        return 0;
    }

    return getArrangementMinimumHeight({
        sectionCount: sections.length,
        adjustmentLayerCount: adjustmentState.layers.length,
        minimapHeight: getRenderedMinimapHeight(
            preferences.showMinimap,
            timelineMinimapPreviewHeight,
            preferences.timelineMinimapHeight
        ),
        hasChords: showsChordRow(chordState),
        surfaceMinimumHeight: getTimelineSurfaceMinimumHeight(
            tracks,
            selectedTrackId,
            preferences.trackHeight,
            showHiddenTracks
        ),
        scratchPadHeight: scratchPadOpen ? getScratchPadRenderedHeight(scratchPadCollapsed, scratchPadHeight) : 0,
    });
};
