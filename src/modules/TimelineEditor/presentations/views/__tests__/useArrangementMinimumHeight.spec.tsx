import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adjustmentLayerStore, markerStore, timelineEditingStore, trackStore } from '#/modules/Arrangement/stores';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultWorkspaceState } from '#/modules/WorkspaceShell/stores';

import { useWorkspaceState } from '../../hooks/useWorkspaceState';
import { useArrangementMinimumHeight } from '../useArrangementMinimumHeight';

const storeValues = vi.hoisted(() => new Map<object, unknown>());
const getTimelineSurfaceMinimumHeight = vi.hoisted(() => vi.fn(() => 64));

vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: object, fallback?: unknown) => storeValues.get(store) ?? fallback,
}));

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    getArrangementBarHeight: (sectionCount: number) => (sectionCount > 0 ? 21 : 0),
    BEAT_RULER_HEIGHT: 22,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
    getAdjustmentLayerStripHeight: (layerCount: number) => layerCount * 20,
}));

vi.mock('../Timeline/ChordTrackLane', () => ({
    CHORD_TRACK_LANE_HEIGHT: 20,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getTimelineSurfaceMinimumHeight,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: { name: 'trackStore' },
    markerStore: { name: 'markerStore' },
    adjustmentLayerStore: { name: 'adjustmentLayerStore' },
    timelineEditingStore: { name: 'timelineEditingStore' },
    defaultTimelineEditingState: { showHiddenTracks: false },
}));

vi.mock('#/modules/MIDI/stores', () => ({
    chordTrackStore: { name: 'chordTrackStore' },
}));

vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: { name: 'preferencesStore' },
}));

vi.mock('../../hooks/useWorkspaceState', () => ({
    useWorkspaceState: vi.fn(),
}));

const audioTrack = { id: 'a', kind: 'audio' };

/** The frame around the arrangement, above and below it. */
const FRAME = 2 * 5;

describe('useArrangementMinimumHeight', () => {
    beforeEach(() => {
        storeValues.clear();
        storeValues.set(trackStore, { tracks: [audioTrack], selectedTrackId: null });
        storeValues.set(markerStore, { markers: [], sections: [{ id: 's' }] });
        storeValues.set(adjustmentLayerStore, { layers: [] });
        storeValues.set(chordTrackStore, { enabled: false, events: [] });
        storeValues.set(preferencesStore, { showMinimap: false, timelineMinimapHeight: 28 });
        vi.mocked(useWorkspaceState).mockReturnValue({ ...defaultWorkspaceState, mode: 'arrange' });
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('is the chrome, one track row and the scrollbar strip for an arrangement with tracks', () => {
        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 64 + 10);
    });

    it('reserves no section bar while the project has no section', () => {
        storeValues.set(markerStore, { markers: [{ id: 'm' }], sections: [] });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 32 + 64 + 10);
    });

    it('passes the current track-height mode to the row floor when only the preference changes', () => {
        const { rerender } = renderHook(() => useArrangementMinimumHeight());

        storeValues.set(preferencesStore, { trackHeight: 'compact', showMinimap: false, timelineMinimapHeight: 28 });
        rerender();

        expect(getTimelineSurfaceMinimumHeight).toHaveBeenLastCalledWith([audioTrack], null, 'compact', false);
    });

    it('tells the row floor when hidden tracks are shown', () => {
        storeValues.set(timelineEditingStore, { showHiddenTracks: true });

        renderHook(() => useArrangementMinimumHeight());

        expect(getTimelineSurfaceMinimumHeight).toHaveBeenLastCalledWith([audioTrack], null, undefined, true);
    });

    it.each([
        { stored: 40, shown: 40 },
        { stored: 28, shown: 18 },
    ])('reserves a stored $stored minimap as its $shown px strip, with no scrollbar', ({ stored, shown }) => {
        storeValues.set(preferencesStore, { showMinimap: true, timelineMinimapHeight: stored });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 64 + shown);
    });

    it('adds the chord lane and adjustment layers when present, and no row for markers', () => {
        storeValues.set(markerStore, { markers: [{ id: 'm' }], sections: [{ id: 's' }] });
        storeValues.set(chordTrackStore, { enabled: true, events: [] });
        storeValues.set(adjustmentLayerStore, { layers: [{ id: 'l' }] });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 20 + 20 + 64 + 10);
    });

    it('adds the scratch pad height only while the pad is open', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            scratchPadOpen: true,
            scratchPadHeight: 150,
        });
        const { result: open } = renderHook(() => useArrangementMinimumHeight());

        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        const { result: closed } = renderHook(() => useArrangementMinimumHeight());

        expect(open.current - closed.current).toBe(150);
    });

    it('reserves only the 30px header strip for a collapsed scratch pad', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            scratchPadOpen: true,
            scratchPadCollapsed: true,
            scratchPadHeight: 150,
        });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 64 + 10 + 30);
    });

    it('follows the live minimap resize preview over the persisted height', () => {
        storeValues.set(preferencesStore, { showMinimap: true, timelineMinimapHeight: 40 });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            timelineMinimapPreviewHeight: 96,
        });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 64 + 96);
    });

    it('ignores a minimap preview while the minimap is hidden', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            timelineMinimapPreviewHeight: 96,
        });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(FRAME + 21 + 22 + 64 + 10);
    });

    it('is zero in the automation workspace, which does not mount the arrangement', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({ ...defaultWorkspaceState, mode: 'automation' });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(0);
    });

    it('is zero while the project has only a master or folder track and the empty state shows', () => {
        storeValues.set(trackStore, {
            tracks: [
                { id: 'master', kind: 'master' },
                { id: 'folder', kind: 'folder' },
            ],
            selectedTrackId: null,
        });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(0);
    });

    it('is zero while the project has only a VCA track, which has no arrangement row', () => {
        storeValues.set(trackStore, {
            tracks: [{ id: 'vca-1', kind: 'vca' }],
            selectedTrackId: null,
        });

        const { result } = renderHook(() => useArrangementMinimumHeight());

        expect(result.current).toBe(0);
    });
});
