/**
 * ChordTrackLane — global chord track rendered above the timeline.
 *
 * This is a **view** (not a component) because it imports use cases directly.
 * Renders colored chord blocks with right-click context menu and drag-to-move. The lane holds only
 * the blocks, so they share the ruler's origin; the track's controls are laid over its right end.
 */

import { type ReactElement, useId, useRef } from 'react';

import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { chordTrackStore } from '#/modules/MIDI/stores';

import { ChordTrackBlocks } from './chordTrack/ChordTrackBlock';
import { ChordTrackControls, ChordTrackStatus } from './chordTrack/ChordTrackControls';
import { ChordTrackMenu } from './chordTrack/ChordTrackMenu';
import {
    type ChordTrackViewState,
    CHORD_TRACK_LANE_HEIGHT,
    defaultChordTrackState,
} from './chordTrack/chordTrackModel';
import {
    buildChordTrackBlocksProps,
    buildChordTrackControlsProps,
    buildChordTrackMenuProps,
} from './chordTrack/chordTrackProps';
import { useChordRowFocus } from './chordTrack/useChordRowFocus';
import { buildChordTrackHandlers, useChordTrackController } from './chordTrack/useChordTrackController';

export { CHORD_TRACK_LANE_HEIGHT } from './chordTrack/chordTrackModel';

type ChordTrackLaneProps = {
    pixelsPerBeat: number;
    scrollX: number;
    /** Timeline viewport width in px, so the off-screen cull tracks the real canvas instead of a fixed guess. */
    viewportWidth: number;
    /**
     * Told of the change that takes the chord row, and the lane with it: the last chord gone with no
     * clips following, or following switched off with no chords. Only a removal passes what to say.
     */
    onRowGone?: (byKey: boolean, removalText?: string) => void;
    /** The row was taken from outside the lane, with the focus in it or in what was opened from it. */
    onFocusLost?: () => void;
};

export const ChordTrackLane = ({
    pixelsPerBeat,
    scrollX,
    viewportWidth,
    onRowGone,
    onFocusLost,
}: ChordTrackLaneProps): ReactElement => {
    const state = useStore<ChordTrackViewState>(chordTrackStore, defaultChordTrackState);
    const controller = useChordTrackController({ state, pixelsPerBeat, scrollX, viewportWidth, onRowGone });
    const handlers = buildChordTrackHandlers(controller);
    const { contextMenu, pending, actionStatus, actionError } = controller;
    const { menuRef, addRef } = controller;
    const followingId = useId();
    const rowRef = useRef<HTMLDivElement>(null);
    const rowFocus = useChordRowFocus({
        rowRef,
        chordIds: state.events.map((event) => event.id),
        addRef,
        onFocusLost: () => {
            // A removal the lane asked for says itself where the focus goes.
            if (!controller.ownRemovalRef.current) {
                onFocusLost?.();
            }
        },
    });

    return (
        // The controls sit beside the lane, which clips what hangs below it, and before it in the tab order.
        <div
            ref={rowRef}
            className="group/chords relative shrink-0"
            onFocus={rowFocus.handleFocus}
            onBlur={rowFocus.handleBlur}
        >
            <ChordTrackControls {...buildChordTrackControlsProps(controller, handlers)} addRef={addRef} />
            <span id={followingId} className="sr-only">
                {state.enabled ? 'Harmonic following on' : 'Harmonic following off'}
            </span>
            <Row
                shrink={false}
                // Clip, not hidden: focusing a chord out of view must not slide the row sideways.
                className="relative bg-timeline-header-slot select-none overflow-clip [-webkit-touch-callout:none]"
                style={{ height: CHORD_TRACK_LANE_HEIGHT }}
                onContextMenu={handlers.handleContextMenu}
                onPointerDown={handlers.handleLanePointerDown}
                onPointerDownCapture={handlers.handlePointerDownCapture}
                onMouseDown={handlers.handleLaneMouseDown}
                role="region"
                aria-label="Chord track"
                aria-describedby={followingId}
                aria-busy={pending}
            >
                <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />
                <ChordTrackBlocks
                    {...buildChordTrackBlocksProps(controller, handlers)}
                    focusedChordId={rowFocus.focusedChordId}
                />
                {contextMenu.kind !== 'none' ? (
                    <ChordTrackMenu
                        {...buildChordTrackMenuProps(controller, handlers, contextMenu)}
                        menuRef={menuRef}
                    />
                ) : null}
            </Row>
        </div>
    );
};
