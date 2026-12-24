/**
 * The chord picker a control outside the chord lane opens, such as the track list's "+" menu. It hangs
 * just under the timeline header at the beat the chord goes to, so a track with no chords needs no row
 * until one is chosen.
 */

import { type KeyboardEvent, type ReactElement, type RefObject, useLayoutEffect } from 'react';

import { ChordTrackStatus } from './chordTrack/ChordTrackControls';
import { ChordPickerPopover } from './chordTrack/ChordTrackMenu';
import { type ChordQuality, getNextChordBeat } from './chordTrack/chordTrackModel';
import { buildChordTrackHandlers, type ChordTrackController } from './chordTrack/useChordTrackController';

/** The popover's `w-48`, so that it stays inside the view. */
const PICKER_WIDTH = 192;

type PickerCardProps = {
    cardRef: RefObject<HTMLDivElement | null>;
    openerRef: RefObject<HTMLElement | null>;
    left: number;
    onPick: (root: number, quality: ChordQuality) => void;
    onClose: () => void;
};

const PickerCard = ({ cardRef, openerRef, left, onPick, onClose }: PickerCardProps): ReactElement => {
    useLayoutEffect(() => {
        const opener = openerRef.current;
        cardRef.current?.querySelector('button')?.focus();
        return () => opener?.focus();
    }, [cardRef, openerRef]);

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
        }
        // These press the focused chord; they must not also reach the transport shortcuts.
        if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
        }
    };

    return (
        <div ref={cardRef} className="absolute top-0 w-48" style={{ left }} onKeyDown={handleKeyDown}>
            <ChordPickerPopover onPick={onPick} />
        </div>
    );
};

export const ChordTimelinePicker = ({ controller }: { controller: ChordTrackController }): ReactElement => {
    const { state, pixelsPerBeat, scrollX, viewportWidth, pending, actionStatus, actionError } = controller;
    const beatX = getNextChordBeat(state.events) * pixelsPerBeat - scrollX;
    const left = Math.max(0, Math.min(beatX, viewportWidth - PICKER_WIDTH));

    return (
        <div className="relative z-30 h-0 shrink-0">
            <ChordTrackStatus pending={pending} actionStatus={actionStatus} actionError={actionError} />
            {controller.showAddMenu ? (
                <PickerCard
                    cardRef={controller.addRef}
                    openerRef={controller.menuOpenerRef}
                    left={left}
                    onPick={(root, quality) => buildChordTrackHandlers(controller).handleQuickAdd(root, quality)}
                    onClose={() => controller.setShowAddMenu(false)}
                />
            ) : null}
        </div>
    );
};
