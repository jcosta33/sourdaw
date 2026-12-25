/**
 * ChordTrackLane — global chord track rendered above the timeline.
 *
 * This is a **view** (not a component) because it imports use cases directly.
 * Renders colored chord blocks with right-click context menu, drag-to-move,
 * and a compact control strip matching the deep-black metallic DAW aesthetic.
 */

import { type ReactElement, useRef } from 'react';

import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { chordTrackStore } from '#/modules/MIDI/stores';

import { ChordTrackBlocks } from './chordTrack/ChordTrackBlock';
import { ChordTrackControls, ChordTrackStatus } from './chordTrack/ChordTrackControls';
import { ChordTrackMenu } from './chordTrack/ChordTrackMenu';
import {
    type ChordTrackViewState,
    CHORD_TRACK_HEADER_HEIGHT,
    CHORD_TRACK_LANE_HEIGHT,
    defaultChordTrackState,
} from './chordTrack/chordTrackModel';
import {
    buildChordTrackBlocksProps,
    buildChordTrackControlsProps,
    buildChordTrackHandlers,
    buildChordTrackMenuProps,
    useChordTrackController,
} from './chordTrack/useChordTrackController';

export { CHORD_TRACK_LANE_HEIGHT } from './chordTrack/chordTrackModel';

type ChordTrackLaneProps = {
    pixelsPerBeat: number;
    scrollX: number;
    /** Timeline viewport width in px, so the off-screen cull tracks the real canvas instead of a fixed guess. */
    viewportWidth: number;
};

export const ChordTrackLane = ({ pixelsPerBeat, scrollX, viewportWidth }: ChordTrackLaneProps): ReactElement => {
    const state = useStore<ChordTrackViewState>(chordTrackStore, defaultChordTrackState);
    const controller = useChordTrackController({ state, pixelsPerBeat, scrollX, viewportWidth });
    const handlers = buildChordTrackHandlers(controller);
    const { contextMenu, pending, actionStatus, actionError } = controller;
    const { menuRef, addRef } = controller;
    const headerRef = useRef<HTMLDivElement>(null);

    return (
        <Stack
            shrink={false}
            className="relative border-b border-border/40 bg-surface-base/60 select-none"
            style={{ height: CHORD_TRACK_LANE_HEIGHT }}
            onContextMenu={(event) => {
                if (event.target instanceof Node && headerRef.current?.contains(event.target)) {
                    return;
                }
                handlers.handleContextMenu(event);
            }}
            role="region"
            aria-label="Chord track"
            aria-busy={pending}
        >
            <Row
                ref={headerRef}
                shrink={false}
                justify="between"
                className="relative border-b border-border/30 bg-surface-base/90 px-2"
                style={{ height: CHORD_TRACK_HEADER_HEIGHT }}
            >
                <ChordTrackControls {...buildChordTrackControlsProps(controller, handlers)} addRef={addRef} />
                <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />
            </Row>
            <ChordTrackBlocks {...buildChordTrackBlocksProps(controller, handlers)} />
            {contextMenu.kind !== 'none' ? (
                <ChordTrackMenu {...buildChordTrackMenuProps(controller, handlers, contextMenu)} menuRef={menuRef} />
            ) : null}
        </Stack>
    );
};
