/**
 * The chord picker a control outside the chord lane opens, such as the track list's "+" menu. It hangs
 * under that control, so a track with no chords needs no row until one is chosen; what came of the
 * choice is said just under the timeline header.
 */

import { type ReactElement } from 'react';

import { ChordPickerCard } from './chordTrack/ChordPickerCard';
import { ChordTrackStatus } from './chordTrack/ChordTrackControls';
import { buildChordTrackHandlers, type ChordTrackController } from './chordTrack/useChordTrackController';

export const ChordTimelinePicker = ({ controller }: { controller: ChordTrackController }): ReactElement => {
    const { pending, actionStatus, actionError } = controller;

    return (
        <div className="relative z-30 h-0 shrink-0">
            <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />
            {controller.showAddMenu ? (
                <ChordPickerCard
                    cardRef={controller.addRef}
                    openerRef={controller.menuOpenerRef}
                    pending={pending}
                    useFlats={controller.useFlats}
                    onPick={(root, quality) => buildChordTrackHandlers(controller).handleQuickAdd(root, quality)}
                    onClose={() => controller.setShowAddMenu(false)}
                />
            ) : null}
        </div>
    );
};
