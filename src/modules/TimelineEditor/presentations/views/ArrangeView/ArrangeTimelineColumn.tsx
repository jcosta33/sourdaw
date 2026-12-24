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

import { type ChordTrackController } from '../Timeline/chordTrack/useChordTrackController';
import { ChordTimelinePicker } from '../Timeline/ChordTimelinePicker';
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
    /** The chord picker that controls outside the chord lane open. */
    chordPicker: ChordTrackController;
};

export const ArrangeTimelineColumn = ({
    layout,
    state,
    timelineContainerRef,
    chordPicker,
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
            {/* Raised, so that the header's shadow falls on the canvas. */}
            <div className="relative z-20 shrink-0 bg-timeline-header-slot shadow-(--shadow-timeline-header)">
                <ArrangementBar pixelsPerBeat={state.pixelsPerBeat} scrollX={state.scrollX} />
                <AdjustmentLayerStrip pixelsPerBeat={state.pixelsPerBeat} scrollX={state.scrollX} />
                <BeatRulerBar />
                {state.hasChords ? (
                    <ChordTrackLane
                        pixelsPerBeat={state.pixelsPerBeat}
                        scrollX={state.scrollX}
                        viewportWidth={layout.viewportWidth}
                    />
                ) : null}
            </div>
            <ChordTimelinePicker controller={chordPicker} />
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
