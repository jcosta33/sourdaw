/**
 * Note-property lane — the velocity/probability/pressure/slide bar chart that
 * sits under the piano roll.
 *
 * ## Scope is the selection's clips, not just the primary clip
 *
 * A selection can span every clip the piano roll has open, and this lane shows
 * and edits exactly what that selection touches: the primary clip's notes
 * always, plus every opened clip that owns a selected note. Each note is
 * addressed through its own clip — every `setValue`/`setValues` call and every
 * undo closure routes by owner clip, the same ownership rule the piano roll's
 * keyboard paths use (`buildNoteOwnershipMaps` in `usePianoRollInteractions`).
 * A single-clip selection therefore behaves exactly as a primary-only lane
 * always did. Opened clips the selection does not touch stay out of the lane;
 * their bars would be uneditable-in-spirit decoration and would crowd the hit
 * test.
 *
 * ## The canvas covers the viewport, not the clip
 *
 * The backing store spans the visible slice of the scroll container this lane
 * is laid out inside, and every bar is drawn translated by that container's
 * `scrollLeft`, so canvas x `0` is the beat at the left edge of the viewport.
 * The element is `position: sticky` inside a wrapper that carries the full
 * content width (`PianoRoll.tsx`, `ClipView/AutomationLane.tsx`), so CSS layout
 * owns the scroll extent and the canvas never has to — the same split
 * `usePianoRollRenderer` uses for the roll above.
 *
 * Nothing here may size the backing store from the clip. A canvas dimension is
 * finite, so `beats * beatWidth * devicePixelRatio` had to fit inside it, which
 * made the reachable beat count inversely proportional to zoom by construction:
 * at the toolbar's 400% the browser's limit landed around beat 102 on a 2x
 * display and beat 68 on a 3x one, and any budget on that product could only
 * pick which of the two to sacrifice.
 */
import { type ReactElement, type RefObject } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';

import { useLaneDragSession } from '../../hooks/useLaneDragSession';

import {
    type MidiNote,
    type NoteCurvePoint,
    type NotePropertyMidiState,
    type NotePropertyTrackState,
    type PianoRollTakeNotes,
    DEFAULT_NOTE_PROPERTY_MIDI_STATE,
    DEFAULT_NOTE_PROPERTY_TRACK_STATE,
    buildLaneNotes,
    buildRampHandleGeometry,
    colorForClipInTracks,
    selectLaneSelection,
} from './notePropertyLane/notePropertyLaneModel';
import { NotePropertyLaneRampOverlay } from './notePropertyLane/NotePropertyLaneRampOverlay';
import { useNotePropertyLaneGesture } from './notePropertyLane/useNotePropertyLaneGesture';
import { useNotePropertyLaneRenderer } from './notePropertyLane/useNotePropertyLaneRenderer';

type NotePropertyLaneProps = {
    clipId: string | null;
    primaryClipNotes?: MidiNote[];
    takeProjections?: ReadonlyMap<string, PianoRollTakeNotes>;
    setFrozenValue?: (viewId: string, value: number) => void;
    /**
     * Track of the primary clip. Kept in the shared lane-props shape every
     * property lane wrapper passes; this lane itself resolves colors per clip
     * across all tracks, because a selection-touched clip may live on any
     * track.
     */
    trackId: string;
    selectedNoteIds: Set<string>;
    /**
     * Notes of the clips the piano roll has open alongside the primary clip,
     * keyed by clip id (the primary clip is excluded). The lane draws and edits
     * the notes of whichever of these clips the selection reaches into.
     */
    openedClipNotes?: Record<string, MidiNote[]>;
    beatWidth: number;
    /**
     * The horizontally scrolling wrapper this lane is laid out inside. Its
     * `clientWidth` is the width the backing store is sized to and its
     * `scrollLeft` is both the drawing origin and the offset every pointer
     * position is mapped through.
     */
    scrollRef: RefObject<HTMLElement | null>;
    /** Extract the 0–127 value from a note for display. */
    getValue: (note: MidiNote) => number;
    /**
     * The note's recorded changes of this value after note-on, drawn as a
     * read-only step line over its bar; absent when the property has none.
     */
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    /** Set the value on the note (called during drag). */
    setValue: (clipId: string, noteId: string, value: number) => void;
    /** Set the values on multiple notes at once (called during ramp drag). */
    setValues?: (clipId: string, updates: { noteId: string; velocity: number }[]) => void;
    /** Label for the lane (used in aria-label and empty-state text). */
    label: string;
    /** Undo action label, e.g. "Change velocity". */
    undoLabel: string;
};

export const NotePropertyLane = ({
    clipId,
    primaryClipNotes,
    takeProjections,
    setFrozenValue,
    selectedNoteIds,
    openedClipNotes,
    beatWidth,
    scrollRef,
    getValue,
    getCurve,
    setValue,
    setValues,
    label,
    undoLabel,
}: NotePropertyLaneProps): ReactElement => {
    const { hasActiveDrag, beginDrag, dragHandlers } = useLaneDragSession();
    const midiState = useStore<NotePropertyMidiState>(midiStore, DEFAULT_NOTE_PROPERTY_MIDI_STATE);
    const trackState = useStore<NotePropertyTrackState>(trackStore, DEFAULT_NOTE_PROPERTY_TRACK_STATE);

    const laneNotes = buildLaneNotes({
        clipId,
        notesByClipId: midiState.notesByClipId,
        primaryClipNotes,
        openedClipNotes,
        selectedNoteIds,
    });
    const { selectedEntries, sortedSelected } = selectLaneSelection(laneNotes, selectedNoteIds);
    const colorForClip = (ownerClipId: string): string => colorForClipInTracks(trackState, ownerClipId);

    const { canvasRef, containerRef } = useNotePropertyLaneRenderer({
        scrollRef,
        laneNotes,
        selectedNoteIds,
        beatWidth,
        colorForClip,
        getValue,
        getCurve,
        label,
    });
    const { handleCanvasPointerDown, handleRampDrag } = useNotePropertyLaneGesture({
        clipId,
        canvasRef,
        containerRef,
        scrollRef,
        laneNotes,
        selectedEntries,
        sortedSelected,
        beatWidth,
        hasActiveDrag,
        beginDrag,
        getValue,
        setValue,
        setValues,
        undoLabel,
        takeProjections,
        setFrozenValue,
    });
    const ramp = buildRampHandleGeometry(sortedSelected, getValue, beatWidth);

    // The move/end handlers live on the container, not on the pressed element: the ramp handles
    // unmount as soon as the selection drops below two notes, and a gesture must not die with them.
    // `touchAction: 'none'` keeps the browser's own pan/zoom from claiming the stroke on touch.
    return (
        <div
            ref={containerRef}
            className="relative h-full w-full"
            style={{ touchAction: 'none' }}
            role="group"
            aria-label={`${label} lane`}
            {...dragHandlers}
        >
            {/*
             * The backing store covers only the visible slice (see the block
             * comment at the top of this file), so the canvas stays pinned to
             * the left edge of the scrollport while the container around it —
             * which carries the clip's full width — scrolls past. The ramp
             * overlay below is plain DOM in content coordinates and keeps
             * scrolling natively.
             */}
            <canvas
                ref={canvasRef}
                className="sticky left-0 block cursor-ns-resize"
                style={{ touchAction: 'none' }}
                onPointerDown={handleCanvasPointerDown}
            />
            {ramp !== null ? <NotePropertyLaneRampOverlay ramp={ramp} onRampDrag={handleRampDrag} /> : null}
        </div>
    );
};
