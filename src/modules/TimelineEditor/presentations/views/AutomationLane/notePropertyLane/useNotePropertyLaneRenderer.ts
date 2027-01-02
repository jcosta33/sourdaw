import { type RefObject } from 'react';

import { type LaneCanvasHandle, useLaneCanvas } from '../../../hooks/useLaneCanvas';
import { drawNotePropertyLane } from '../../../renderers/notePropertyLane/notePropertyLaneRenderer';

import { type LaneNoteEntry, type MidiNote, type NoteCurvePoint } from './notePropertyLaneModel';

type NotePropertyLaneRendererOptions = {
    scrollRef: RefObject<HTMLElement | null>;
    laneNotes: LaneNoteEntry[];
    selectedNoteIds: ReadonlySet<string>;
    beatWidth: number;
    originBeat?: number;
    gridOriginBeat?: number;
    colorForClip: (clipId: string) => string;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    label: string;
};

/** Paints the lane's bars over its ground whenever the visible slice, the selection or the values change. */
export const useNotePropertyLaneRenderer = ({
    scrollRef,
    ...lane
}: NotePropertyLaneRendererOptions): LaneCanvasHandle =>
    useLaneCanvas(scrollRef, (target) => drawNotePropertyLane({ ...target, ...lane }));
