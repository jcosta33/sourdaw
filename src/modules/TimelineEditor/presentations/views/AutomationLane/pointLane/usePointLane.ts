import { type RefObject } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';

import { type LaneCanvasHandle, useLaneCanvas } from '../../../hooks/useLaneCanvas';
import { drawLaneGround, prepareLaneCanvas } from '../../../renderers/notePropertyLane/laneCanvas';
import { getNotePalette } from '../../../renderers/pianoRoll/notePalette';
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
    /** The clip's note line colour, readable on the lane. */
    color: string;
};

// The palette reads theme tokens: taking the revision keeps a theme change from reusing the old colour.
const readPointColor = (clipColor: string, _themeRevision: number): string => getNotePalette(clipColor).barCap;

/** The ground, measured size and colour of a lane that draws a clip's points. */
export const usePointLane = ({ clipId, scrollRef, beatWidth, midValue }: PointLaneOptions): PointLane => {
    const trackState = useStore<NotePropertyTrackState>(trackStore, DEFAULT_NOTE_PROPERTY_TRACK_STATE);
    const { canvasRef, containerRef, height, width } = useLaneCanvas(scrollRef, (target) => {
        const surface = prepareLaneCanvas(target);
        if (surface) {
            drawLaneGround({ ...surface, beatWidth, midY: laneYForValue(midValue, surface.height) });
        }
    });

    const clipColor = colorForClipInTracks(trackState, clipId ?? '');
    const color = readPointColor(clipColor, useThemeRevision());

    return { canvasRef, containerRef, height: height || UNMEASURED_LANE_HEIGHT, width, color };
};
