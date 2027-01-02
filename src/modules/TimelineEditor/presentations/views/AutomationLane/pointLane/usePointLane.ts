import { type RefObject, useEffect } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';

import { resolveClipBeatOriginForTracks, resolveClipSongGridOriginForTracks } from '../../../helpers/audibleNoteWindow';
import { POINT_LANE_LEAD } from '../../../helpers/pianoRollConstants';
import { type LaneCanvasHandle, useLaneCanvas } from '../../../hooks/useLaneCanvas';
import {
    type LaneCanvasTarget,
    drawLaneGround,
    prepareLaneCanvas,
} from '../../../renderers/notePropertyLane/laneCanvas';
import { getNotePalette } from '../../../renderers/pianoRoll/notePalette';
import {
    type NotePropertyTrackState,
    DEFAULT_NOTE_PROPERTY_TRACK_STATE,
    POINT_LANE_BOTTOM_PAD,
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

type PointLane = Omit<LaneCanvasHandle, 'width'> & {
    /** The clip's note line colour, readable on the lane. */
    color: string;
    originBeat: number;
};

// The palette reads theme tokens: taking the revision keeps a theme change from reusing the old colour.
const readPointColor = (clipColor: string, _themeRevision: number): string => getNotePalette(clipColor).barCap;

/** The scroller's lead-in is for what lies left of beat 0, so scrolling takes it away pixel by pixel. */
const clipScrolledLead = (scroller: HTMLElement): void => {
    const hidden = Math.min(POINT_LANE_LEAD, scroller.scrollLeft);
    scroller.style.setProperty('clip-path', `inset(0 0 0 ${hidden}px)`);
};

/** The ground, measured size and colour of a lane that draws a clip's points. */
export const usePointLane = ({ clipId, scrollRef, beatWidth, midValue }: PointLaneOptions): PointLane => {
    const trackState = useStore<NotePropertyTrackState>(trackStore, DEFAULT_NOTE_PROPERTY_TRACK_STATE);
    const originBeat = resolveClipBeatOriginForTracks(clipId, trackState.tracks);
    const gridOriginBeat = resolveClipSongGridOriginForTracks(clipId, trackState.tracks);
    // This paint runs on mount and on every scroll, so the clip is in place before and after the first one.
    const paintGround = (target: LaneCanvasTarget): void => {
        if (target.scrollElement) {
            clipScrolledLead(target.scrollElement);
        }
        const surface = prepareLaneCanvas({ ...target, lead: POINT_LANE_LEAD });
        if (surface) {
            const midY = laneYForValue(midValue, surface.height, POINT_LANE_BOTTOM_PAD);
            drawLaneGround({ ...surface, beatWidth, midY, originBeat, gridOriginBeat });
        }
    };
    // Without a clip the lane shows a notice in place of its container.
    const { canvasRef, containerRef, height } = useLaneCanvas(scrollRef, paintGround, clipId !== null);

    // The scroller outlives this lane and serves lanes that have no lead-in.
    useEffect(() => {
        const scroller = scrollRef.current;
        return () => {
            scroller?.style.removeProperty('clip-path');
        };
    }, [scrollRef]);

    const clipColor = colorForClipInTracks(trackState, clipId ?? '');
    const color = readPointColor(clipColor, useThemeRevision());

    return { canvasRef, containerRef, height: height || UNMEASURED_LANE_HEIGHT, color, originBeat };
};
