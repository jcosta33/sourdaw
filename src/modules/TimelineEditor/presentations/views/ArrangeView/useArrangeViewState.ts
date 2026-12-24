import { useLayoutEffect, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { adjustmentLayerStore, markerStore, timelineViewStore } from '#/modules/Arrangement/stores';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { setTimelineMinimapHeight } from '#/modules/Preferences/useCases';
import { updateWorkspaceState } from '#/modules/WorkspaceShell/useCases';
import { normalizeTimelineMinimapHeight } from '#/utils/TimelineMinimap/timelineMinimapHeight';

type MinimapResizeState = {
    persistedHeight: number;
    visible: boolean;
    previewHeight: number | null;
};

type PreferencesSnapshot = NonNullable<ReturnType<typeof preferencesStore.getSnapshot>>;
type TimelineViewSnapshot = NonNullable<ReturnType<typeof timelineViewStore.getSnapshot>>;
type MarkerSnapshot = NonNullable<ReturnType<typeof markerStore.getSnapshot>>;
type ChordSnapshot = NonNullable<ReturnType<typeof chordTrackStore.getSnapshot>>;
type AdjustmentSnapshot = NonNullable<ReturnType<typeof adjustmentLayerStore.getSnapshot>>;

const isMinimapTruthChanged = (state: MinimapResizeState, persistedHeight: number, visible: boolean): boolean =>
    state.persistedHeight !== persistedHeight || state.visible !== visible;

const readActiveMinimapHeight = (state: MinimapResizeState, persistedHeight: number, truthChanged: boolean): number => {
    if (truthChanged) {
        return persistedHeight;
    }
    return state.previewHeight ?? persistedHeight;
};

const readHasMarkers = (markerState: MarkerSnapshot): boolean => markerState.markers.length > 0;

const readHasChords = (chordState: ChordSnapshot): boolean => chordState.events.length > 0 || chordState.enabled;

const readAdjustmentLayerCount = (adjustmentState: AdjustmentSnapshot): number => adjustmentState.layers.length;

const readPixelsPerBeat = (viewState: TimelineViewSnapshot): number => viewState.pixelsPerBeat;

const readScrollX = (viewState: TimelineViewSnapshot): number => viewState.scrollX;

const readMinimapHeight = (showMinimap: boolean, activeMinimapHeight: number): number =>
    showMinimap ? activeMinimapHeight : 0;

const useArrangeMinimapState = (preferences: PreferencesSnapshot) => {
    const showMinimap = preferences.showMinimap;
    const persistedMinimapHeight = normalizeTimelineMinimapHeight(preferences.timelineMinimapHeight);
    const [minimapResizeState, setMinimapResizeState] = useState<MinimapResizeState>({
        persistedHeight: persistedMinimapHeight,
        visible: showMinimap,
        previewHeight: null,
    });
    const minimapTruthChanged = isMinimapTruthChanged(minimapResizeState, persistedMinimapHeight, showMinimap);
    if (minimapTruthChanged) {
        setMinimapResizeState({
            persistedHeight: persistedMinimapHeight,
            visible: showMinimap,
            previewHeight: null,
        });
    }
    const activeMinimapHeight = readActiveMinimapHeight(
        minimapResizeState,
        persistedMinimapHeight,
        minimapTruthChanged
    );
    const handleMinimapResizePreview = (height: number): void => {
        setMinimapResizeState((current) => ({
            ...current,
            previewHeight: normalizeTimelineMinimapHeight(height),
        }));
    };
    const handleMinimapResizeCommit = (height: number): void => {
        const normalizedHeight = normalizeTimelineMinimapHeight(height);
        setMinimapResizeState((current) => ({
            ...current,
            previewHeight: normalizedHeight,
        }));
        setTimelineMinimapHeight(normalizedHeight);
    };
    const handleMinimapResizeCancel = (): void => {
        setMinimapResizeState((current) => ({
            ...current,
            previewHeight: null,
        }));
    };
    const minimapPreviewHeight = minimapResizeState.previewHeight;
    useLayoutEffect(() => {
        updateWorkspaceState({ timelineMinimapPreviewHeight: minimapPreviewHeight });
    }, [minimapPreviewHeight]);
    useLayoutEffect(() => {
        return () => updateWorkspaceState({ timelineMinimapPreviewHeight: null });
    }, []);
    return {
        showMinimap,
        persistedMinimapHeight,
        activeMinimapHeight,
        minimapPreviewHeight,
        handleMinimapResizePreview,
        handleMinimapResizeCommit,
        handleMinimapResizeCancel,
    };
};

export const useArrangeViewState = () => {
    const viewState = useStore(timelineViewStore, {
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 12,
        autoScrollEnabled: true,
    });
    const markerState = useStore(markerStore, { markers: [], sections: [] });
    const chordState = useStore(chordTrackStore, { enabled: false, events: [] });
    const adjustmentState = useStore(adjustmentLayerStore, { layers: [] });
    const preferences = useStore(preferencesStore);
    const minimap = useArrangeMinimapState(preferences);
    const hasMarkers = readHasMarkers(markerState);
    const hasChords = readHasChords(chordState);
    const adjustmentLayerCount = readAdjustmentLayerCount(adjustmentState);
    const pixelsPerBeat = readPixelsPerBeat(viewState);
    const scrollX = readScrollX(viewState);
    const minimapHeight = readMinimapHeight(minimap.showMinimap, minimap.activeMinimapHeight);
    return {
        ...minimap,
        minimapHeight,
        chordState,
        hasMarkers,
        hasChords,
        adjustmentLayerCount,
        pixelsPerBeat,
        scrollX,
    };
};

export type ArrangeViewState = ReturnType<typeof useArrangeViewState>;
