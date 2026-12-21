import { type ReactElement, type RefObject } from 'react';

import { Stack } from '#/components/layout';
import {
    AdjustmentLayerStrip,
    ArrangementBar,
    BeatRulerBar,
    MarkerLane,
    TimelineMinimap,
    TimelineSurface,
} from '#/modules/Arrangement/presentations/views';
import { closeScratchPad, updateWorkspaceState } from '#/modules/WorkspaceShell/useCases';
import { MIN_TIMELINE_COLUMN_WIDTH } from '#/utils/Layout/allocateMainFirstWidths';

import { ChordTrackLane } from '../Timeline/ChordTrackLane';
import { ScratchPadView } from '../Timeline/ScratchPadView';
import { TimelineMinimapResizeHandle } from '../TimelineMinimapResizeHandle';

import { TimelineHScrollbar } from './TimelineHScrollbar';
import { type ArrangeViewLayoutState } from './useArrangeViewLayout';
import { type ArrangeViewState } from './useArrangeViewState';

type ArrangeTimelineColumnProps = {
    layout: ArrangeViewLayoutState;
    state: ArrangeViewState;
    timelineContainerRef: RefObject<HTMLDivElement | null>;
};

export const ArrangeTimelineColumn = ({
    layout,
    state,
    timelineContainerRef,
}: ArrangeTimelineColumnProps): ReactElement => {
    const { workspace } = layout;
    return (
        <Stack
            grow
            id={layout.timelineColumnId}
            className="overflow-hidden relative min-w-0"
            ref={timelineContainerRef}
            style={{ minWidth: MIN_TIMELINE_COLUMN_WIDTH }}
        >
            <ArrangementBar pixelsPerBeat={state.pixelsPerBeat} scrollX={state.scrollX} />
            <AdjustmentLayerStrip pixelsPerBeat={state.pixelsPerBeat} scrollX={state.scrollX} />
            {state.hasMarkers ? <MarkerLane pixelsPerBeat={state.pixelsPerBeat} scrollX={state.scrollX} /> : null}
            {state.showMinimap ? (
                <div className="relative shrink-0" style={{ height: state.activeMinimapHeight }}>
                    <TimelineMinimap height={state.activeMinimapHeight} />
                    <TimelineMinimapResizeHandle
                        height={state.activeMinimapHeight}
                        persistedHeight={state.persistedMinimapHeight}
                        onPreview={state.handleMinimapResizePreview}
                        onCommit={state.handleMinimapResizeCommit}
                        onCancel={state.handleMinimapResizeCancel}
                    />
                </div>
            ) : null}
            <BeatRulerBar />
            {state.hasChords ? (
                <ChordTrackLane
                    pixelsPerBeat={state.pixelsPerBeat}
                    scrollX={state.scrollX}
                    viewportWidth={layout.viewportWidth}
                />
            ) : null}
            <TimelineSurface />
            <TimelineHScrollbar
                controlsId={layout.timelineColumnId}
                scrollX={state.scrollX}
                pixelsPerBeat={state.pixelsPerBeat}
                tracks={layout.tracks}
                viewportWidth={layout.viewportWidth}
            />
            {workspace.scratchPadOpen ? (
                <ScratchPadView
                    height={workspace.scratchPadHeight}
                    collapsed={workspace.scratchPadCollapsed}
                    onCollapsedChange={(collapsed) => updateWorkspaceState({ scratchPadCollapsed: collapsed })}
                    onToggle={closeScratchPad}
                />
            ) : null}
        </Stack>
    );
};
