import { type RefObject } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';

import { type LaneCanvasHandle, useLaneCanvas } from '../../../hooks/useLaneCanvas';
import { drawLaneGround, prepareLaneCanvas } from '../../../renderers/notePropertyLane/laneCanvas';
import { getNoteLineCss } from '../../../renderers/pianoRoll/notePalette';
import {
    type NotePropertyTrackState,
    DEFAULT_NOTE_PROPERTY_TRACK_STATE,
    colorForClipInTracks,
    laneYForValue,
} from '../notePropertyLane/notePropertyLaneModel';

/** The height points are placed against until the lane is laid out. */
const UNMEASURED_LANE_HEIGHT = 80;

type PointLaneOptions = {
    clipId: string | null;
    scrollRef: RefObject<HTMLElement | null>;
    beatWidth: number;
    /** Where the ground's reference line sits on the 0–127 value scale. */
    midValue: number;
};

type PointLane = LaneCanvasHandle & {
    /** The clip's note line colour. */
    color: string;
};

/** The ground, measured height and colour of a lane that draws a clip's points. */
export const usePointLane = ({ clipId, scrollRef, beatWidth, midValue }: PointLaneOptions): PointLane => {
    const trackState = useStore<NotePropertyTrackState>(trackStore, DEFAULT_NOTE_PROPERTY_TRACK_STATE);
    const { canvasRef, containerRef, height } = useLaneCanvas(scrollRef, (target) => {
        const surface = prepareLaneCanvas(target);
        if (surface) {
            drawLaneGround({ ...surface, beatWidth, midY: laneYForValue(midValue, surface.height) });
        }
    });

    return {
        canvasRef,
        containerRef,
        height: height || UNMEASURED_LANE_HEIGHT,
        color: getNoteLineCss(colorForClipInTracks(trackState, clipId ?? '')),
    };
};
