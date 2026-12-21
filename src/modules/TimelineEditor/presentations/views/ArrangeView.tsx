import { type ReactElement, useRef } from 'react';

import { Row, Stack } from '#/components/layout';
import { TrackListView } from '#/modules/Arrangement/presentations/views';
import { SessionView } from '#/modules/SessionLauncher/presentations/views';
import { SESSION_VIEW_WIDTH_BOUNDS, TRACK_LIST_WIDTH_BOUNDS } from '#/utils/Layout/panelDimensionBounds';

import { ResizeHandle } from '../components/ResizeHandle';

import { getArrangementChromeHeight } from './arrangementLayout';
import { ArrangeTimelineColumn } from './ArrangeView/ArrangeTimelineColumn';
import { EmptyArrangeOverlay } from './ArrangeView/EmptyArrangeOverlay';
import { readArrangeColumnWidths, useArrangeViewLayout } from './ArrangeView/useArrangeViewLayout';
import { useArrangeViewState } from './ArrangeView/useArrangeViewState';

export const ArrangeView = (): ReactElement => {
    const arrangeRowRef = useRef<HTMLDivElement>(null);
    const timelineContainerRef = useRef<HTMLDivElement>(null);
    const layout = useArrangeViewLayout({ arrangeRowRef, timelineContainerRef });
    const state = useArrangeViewState();
    if (!layout.hasUserTracks) {
        return (
            <Row align="stretch" className="h-full relative">
                <EmptyArrangeOverlay />
            </Row>
        );
    }
    const { workspace } = layout;
    const { displayedSessionWidth, displayedTrackListWidth, trackListValueMin } = readArrangeColumnWidths(layout);
    const trackListChromeHeight = getArrangementChromeHeight({
        adjustmentLayerCount: state.adjustmentLayerCount,
        hasMarkers: state.hasMarkers,
        minimapHeight: state.minimapHeight,
        hasChords: state.hasChords,
    });
    return (
        <Row align="stretch" className="h-full" ref={arrangeRowRef}>
            {workspace.dualViewOpen ? (
                <>
                    <Stack
                        className="border-r border-border/20 bg-surface-base"
                        style={{ width: displayedSessionWidth }}
                    >
                        <SessionView />
                    </Stack>
                    <ResizeHandle
                        direction="vertical"
                        label="Resize session view"
                        valueNow={displayedSessionWidth}
                        valueMin={Math.min(SESSION_VIEW_WIDTH_BOUNDS.min, Math.round(displayedSessionWidth))}
                        valueMax={SESSION_VIEW_WIDTH_BOUNDS.max}
                        onResize={layout.handleSessionResize}
                        onSetSize={layout.handleSessionSetSize}
                        onResizeEnd={layout.handleSessionResizeEnd}
                    />
                </>
            ) : null}
            {workspace.trackListOpen ? (
                <>
                    <TrackListView
                        style={{ width: displayedTrackListWidth, minWidth: displayedTrackListWidth }}
                        extraHeaderHeight={trackListChromeHeight}
                    />
                    <ResizeHandle
                        direction="vertical"
                        label="Resize track list"
                        valueNow={displayedTrackListWidth}
                        valueMin={trackListValueMin}
                        valueMax={TRACK_LIST_WIDTH_BOUNDS.max}
                        onResize={layout.handleTrackListResize}
                        onSetSize={layout.handleTrackListSetSize}
                        onResizeEnd={layout.handleTrackListResizeEnd}
                    />
                </>
            ) : null}
            <ArrangeTimelineColumn layout={layout} state={state} timelineContainerRef={timelineContainerRef} />
        </Row>
    );
};
