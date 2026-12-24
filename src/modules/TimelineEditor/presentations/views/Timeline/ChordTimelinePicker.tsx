/**
 * The chord picker a control outside the chord lane opens, such as the track list's "+" menu. It hangs
 * just under the timeline header at the beat the chord goes to, so a track with no chords needs no row
 * until one is chosen.
 */

import { type ReactElement } from 'react';

import { ChordPickerCard } from './chordTrack/ChordPickerCard';
import { ChordTrackStatus } from './chordTrack/ChordTrackControls';
import { getNextChordBeat } from './chordTrack/chordTrackModel';
import { buildChordTrackHandlers, type ChordTrackController } from './chordTrack/useChordTrackController';

/** The popover's `w-48`, so that it stays inside the view. */
const PICKER_WIDTH = 192;

export const ChordTimelinePicker = ({ controller }: { controller: ChordTrackController }): ReactElement => {
    const { state, pixelsPerBeat, scrollX, viewportWidth, pending, actionStatus, actionError } = controller;
    const beatX = getNextChordBeat(state.events) * pixelsPerBeat - scrollX;
    const left = Math.max(0, Math.min(beatX, viewportWidth - PICKER_WIDTH));

    return (
        <div className="relative z-30 h-0 shrink-0">
            <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />
            {controller.showAddMenu ? (
                <ChordPickerCard
                    cardRef={controller.addRef}
                    openerRef={controller.menuOpenerRef}
                    className="absolute top-0 w-48"
                    style={{ left }}
                    onPick={(root, quality) => buildChordTrackHandlers(controller).handleQuickAdd(root, quality)}
                    onClose={() => controller.setShowAddMenu(false)}
                />
            ) : null}
        </div>
    );
};
