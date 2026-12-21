import { type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';

import { setSessionViewWidth, setTrackListWidth } from '#/modules/WorkspaceShell/useCases';
import {
    allocateMainFirstWidths,
    ARRANGE_RESIZE_HANDLE_WIDTH,
    MIN_TIMELINE_COLUMN_WIDTH,
} from '#/utils/Layout/allocateMainFirstWidths';
import { SESSION_VIEW_WIDTH_BOUNDS, TRACK_LIST_WIDTH_BOUNDS } from '#/utils/Layout/panelDimensionBounds';
import { clamp } from '#/utils/Math/clamp';

import { useTracks } from '../../hooks/useTracks';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';

type ArrangeViewLayoutOptions = {
    arrangeRowRef: RefObject<HTMLDivElement | null>;
    timelineContainerRef: RefObject<HTMLDivElement | null>;
};

const hasUserArrangeTracks = (tracks: ReturnType<typeof useTracks>['tracks']): boolean =>
    tracks.some((track) => track.kind !== 'master' && track.kind !== 'folder');

const useArrangeTrackListWidth = (externalWidth: number, setPersistedWidth: (width: number) => void) => {
    const [localWidth, setLocalWidth] = useState(externalWidth);
    const [previousExternalWidth, setPreviousExternalWidth] = useState(externalWidth);
    const widthRef = useRef(localWidth);
    if (previousExternalWidth !== externalWidth) {
        setPreviousExternalWidth(externalWidth);
        setLocalWidth(externalWidth);
    }
    useLayoutEffect(() => {
        widthRef.current = externalWidth;
    }, [externalWidth]);
    const handleTrackListResize = (delta: number): void => {
        const next = clamp(widthRef.current + delta, TRACK_LIST_WIDTH_BOUNDS.min, TRACK_LIST_WIDTH_BOUNDS.max);
        widthRef.current = next;
        setLocalWidth(next);
    };
    const handleTrackListSetSize = (size: number): void => {
        const next = clamp(size, TRACK_LIST_WIDTH_BOUNDS.min, TRACK_LIST_WIDTH_BOUNDS.max);
        widthRef.current = next;
        setLocalWidth(next);
        setPersistedWidth(next);
    };
    const handleTrackListResizeEnd = (): void => {
        setPersistedWidth(widthRef.current);
    };
    return {
        localWidth,
        handleTrackListResize,
        handleTrackListSetSize,
        handleTrackListResizeEnd,
    };
};

const useArrangeSessionWidth = (externalWidth: number, setPersistedWidth: (width: number) => void) => {
    const [localWidth, setLocalWidth] = useState(externalWidth);
    const [previousExternalWidth, setPreviousExternalWidth] = useState(externalWidth);
    const widthRef = useRef(localWidth);
    if (previousExternalWidth !== externalWidth) {
        setPreviousExternalWidth(externalWidth);
        setLocalWidth(externalWidth);
    }
    const handleSessionResize = (delta: number): void => {
        setLocalWidth((previous) => {
            const next = clamp(previous + delta, SESSION_VIEW_WIDTH_BOUNDS.min, SESSION_VIEW_WIDTH_BOUNDS.max);
            widthRef.current = next;
            return next;
        });
    };
    const handleSessionSetSize = (size: number): void => {
        const next = clamp(size, SESSION_VIEW_WIDTH_BOUNDS.min, SESSION_VIEW_WIDTH_BOUNDS.max);
        widthRef.current = next;
        setLocalWidth(next);
        setPersistedWidth(next);
    };
    const handleSessionResizeEnd = (): void => {
        setPersistedWidth(widthRef.current);
    };
    return {
        localWidth,
        handleSessionResize,
        handleSessionSetSize,
        handleSessionResizeEnd,
    };
};

export const useArrangeViewLayout = (options: ArrangeViewLayoutOptions) => {
    const { arrangeRowRef, timelineContainerRef } = options;
    const { tracks } = useTracks();
    const workspace = useWorkspaceState();
    const hasUserTracks = hasUserArrangeTracks(tracks);
    const { localWidth: localTrackListWidth, ...trackListHandlers } = useArrangeTrackListWidth(
        workspace.trackListWidth,
        setTrackListWidth
    );
    const { localWidth: localSessionWidth, ...sessionHandlers } = useArrangeSessionWidth(
        workspace.sessionViewWidth,
        setSessionViewWidth
    );
    const timelineColumnId = useId();
    const [arrangeWidth, setArrangeWidth] = useState(0);
    const [viewportWidth, setViewportWidth] = useState(window.innerWidth);
    useLayoutEffect(() => {
        const arrangeRow = arrangeRowRef.current;
        const timeline = timelineContainerRef.current;
        const observer = new ResizeObserver(() => {
            if (arrangeRow) {
                setArrangeWidth(arrangeRow.clientWidth);
            }
            if (timeline) {
                setViewportWidth(timeline.clientWidth);
            }
        });
        if (arrangeRow) {
            observer.observe(arrangeRow);
            setArrangeWidth(arrangeRow.clientWidth);
        }
        if (timeline) {
            observer.observe(timeline);
            setViewportWidth(timeline.clientWidth);
        }
        return () => observer.disconnect();
    }, [hasUserTracks, arrangeRowRef, timelineContainerRef]);
    return {
        tracks,
        workspace,
        hasUserTracks,
        localTrackListWidth,
        localSessionWidth,
        ...trackListHandlers,
        ...sessionHandlers,
        timelineColumnId,
        arrangeWidth,
        viewportWidth,
    };
};

export type ArrangeViewLayoutState = ReturnType<typeof useArrangeViewLayout>;

export const readArrangeColumnWidths = (layout: ArrangeViewLayoutState) => {
    const { workspace } = layout;
    const arrangeSides: Array<{ preferred: number; min: number }> = [];
    if (workspace.dualViewOpen) {
        arrangeSides.push({ preferred: layout.localSessionWidth, min: SESSION_VIEW_WIDTH_BOUNDS.min });
    }
    if (workspace.trackListOpen) {
        arrangeSides.push({ preferred: layout.localTrackListWidth, min: TRACK_LIST_WIDTH_BOUNDS.min });
    }
    let arrangeHandleCount = 0;
    if (workspace.dualViewOpen) {
        arrangeHandleCount += 1;
    }
    if (workspace.trackListOpen) {
        arrangeHandleCount += 1;
    }
    const arranged = allocateMainFirstWidths({
        available: layout.arrangeWidth - arrangeHandleCount * ARRANGE_RESIZE_HANDLE_WIDTH,
        minMain: MIN_TIMELINE_COLUMN_WIDTH,
        sides: arrangeSides,
    });
    let displayedSessionWidth = layout.localSessionWidth;
    if (workspace.dualViewOpen) {
        displayedSessionWidth = arranged.sides[0] ?? layout.localSessionWidth;
    }
    let displayedTrackListWidth = layout.localTrackListWidth;
    if (workspace.trackListOpen) {
        const trackListIndex = workspace.dualViewOpen ? 1 : 0;
        displayedTrackListWidth = arranged.sides[trackListIndex] ?? layout.localTrackListWidth;
    }
    const trackListValueMin = Math.min(TRACK_LIST_WIDTH_BOUNDS.min, Math.round(displayedTrackListWidth));
    return { displayedSessionWidth, displayedTrackListWidth, trackListValueMin };
};
