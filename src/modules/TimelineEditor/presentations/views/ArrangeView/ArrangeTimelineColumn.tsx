import { type ReactElement, type RefObject, useRef } from 'react';

import { Stack } from '#/components/layout';
import {
    AdjustmentLayerStrip,
    ArrangementBar,
    BeatRulerBar,
    TimelineMinimap,
    TimelineSurface,
} from '#/modules/Arrangement/presentations/views';
import { closeScratchPad, updateWorkspaceState } from '#/modules/WorkspaceShell/useCases';
import { MIN_TIMELINE_COLUMN_WIDTH } from '#/utils/Layout/allocateMainFirstWidths';
import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';

import { getBeatRulerHeight } from '../arrangementLayout';
import { ChordTimelinePicker } from '../Timeline/ChordTimelinePicker';
import { type ChordTrackController } from '../Timeline/chordTrack/useChordTrackController';
import { ChordTrackRow } from '../Timeline/ChordTrackRow';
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

const focusRulerIn = (header: HTMLElement | null): void => {
    focusWithoutTabStop(header?.querySelector<HTMLElement>('[aria-label="Beat ruler"]') ?? null);
};

export const ArrangeTimelineColumn = ({
    layout,
    state,
    timelineContainerRef,
    chordPicker,
}: ArrangeTimelineColumnProps): ReactElement => {
    const { workspace } = layout;
    const headerRef = useRef<HTMLDivElement>(null);
    // The section bar and the layer strip leave with their last item; the ruler is what stays.
    const focusRuler = (): void => focusRulerIn(headerRef.current);
    // One strip under the canvas: the overview, or the plain scrollbar while the overview is off.
    let scrollStrip: ReactElement;
    if (state.showMinimap) {
        scrollStrip = (
            <div className="relative shrink-0" style={{ height: state.minimapHeight }}>
                <TimelineMinimap height={state.activeMinimapHeight} controlsId={layout.timelineColumnId} />
                <TimelineMinimapResizeHandle
                    height={state.activeMinimapHeight}
                    persistedHeight={state.persistedMinimapHeight}
                    onPreview={state.handleMinimapResizePreview}
                    onCommit={state.handleMinimapResizeCommit}
                    onCancel={state.handleMinimapResizeCancel}
                />
            </div>
        );
    } else {
        scrollStrip = (
            <TimelineHScrollbar
                controlsId={layout.timelineColumnId}
                scrollX={state.scrollX}
                pixelsPerBeat={state.pixelsPerBeat}
                tracks={layout.tracks}
                viewportWidth={layout.viewportWidth}
            />
        );
    }
    return (
        <Stack
            grow
            id={layout.timelineColumnId}
            // Clip, not hidden: focusing something in the header out of view must not scroll the column.
            className="overflow-clip relative min-w-0"
            ref={timelineContainerRef}
            style={{ minWidth: MIN_TIMELINE_COLUMN_WIDTH }}
        >
            {/* Raised, so that the header's shadow falls on the canvas. */}
            <div
                ref={headerRef}
                className="relative z-20 shrink-0 bg-timeline-header-slot shadow-(--shadow-timeline-header)"
            >
                <ArrangementBar
                    pixelsPerBeat={state.pixelsPerBeat}
                    scrollX={state.scrollX}
                    focusAfterCollapse={focusRuler}
                />
                <AdjustmentLayerStrip
                    pixelsPerBeat={state.pixelsPerBeat}
                    scrollX={state.scrollX}
                    focusAfterCollapse={focusRuler}
                />
                <BeatRulerBar height={getBeatRulerHeight(state)} />
                <ChordTrackRow
                    hasChords={state.hasChords}
                    pixelsPerBeat={state.pixelsPerBeat}
                    scrollX={state.scrollX}
                    viewportWidth={layout.viewportWidth}
                    onRemovedByKey={focusRuler}
                />
            </div>
            <ChordTimelinePicker controller={chordPicker} />
            <TimelineSurface />
            {scrollStrip}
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
