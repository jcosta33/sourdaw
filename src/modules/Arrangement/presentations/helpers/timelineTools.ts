/**
 * Tool-specific mousedown handlers for the timeline canvas.
 *
 * Each function returns `true` if the event was fully handled (caller should
 * return early) or `false` to continue with the general select/drag logic.
 */
import { type RefObject } from 'react';

import { getAutomationLanes } from '#/modules/Automation/useCases';

import { type AutomationPoint } from '../../models/AutomationViewTypes';
import { type InlineMidiTimingClip, resolveInlineNoteBeat } from '../../models/InlineMidiGeometry';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { splitClipWithUndo } from '../../useCases/clipEditing/splitClipWithUndo';
import { type CommitInlineAutomationPaintInput } from '../../useCases/timelineInteractions/commitInlineAutomationPaint';
import { commitInlineMidiNoteCreate } from '../../useCases/timelineInteractions/commitInlineMidiNoteCreate';
import { commitInlineMidiNoteDelete } from '../../useCases/timelineInteractions/commitInlineMidiNoteDelete';
import { floorToGridCell } from '../../useCases/timelineInteractions/floorToGridCell';
import { getGridSnap } from '../../useCases/timelineInteractions/getGridSnap';
import { hitTestAutomationSubLane } from '../../useCases/timelineInteractions/hitTestAutomationSubLane';
import { type ClipHitResult, hitTestClip } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { hitTestTrack } from '../../useCases/timelineInteractions/hitTestClip/hitTestTrack';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';

import { getContentY, resolveTrackAtY, valueAtTrackY } from './timelineMouse';

type AutoDragRef = RefObject<CommitInlineAutomationPaintInput | null>;
type DrawDragRef = RefObject<{ trackId: string; startBeat: number; clipType: 'audio' | 'midi' } | null>;

// ── Cut tool ─────────────────────────────────────────────────────────────────

export const handleCutTool = (x: number, y: number, beat: number): boolean => {
    const hit = hitTestClip(x, y);
    if (!hit) {
        return true; // consumed, no clip hit
    }
    // Delegate to the use case that owns the split's undo composition. The
    // hand-rolled entry here identified the "new" clips with a startBeat
    // heuristic that missed the left half (it keeps the original id) and any
    // zero-crossing-snapped right half, so undo re-added the full clip over the
    // surviving left half and redo split the trimmed half — a silent no-op.
    splitClipWithUndo(hit.clipId, beat);
    return true;
};

// ── Draw tool ─────────────────────────────────────────────────────────────────

// The cell of the visible grid under the pointer, in arrangement beats, mapped into
// the note's own beats; not the nearest grid line, so the note lands where the
// user sees the pointer. Length is the grid step, as in the piano roll; with the
// grid off `addMidiNote` applies its minimum note length.
const stampInlineMidiNote = (hit: ClipHitResult, clip: InlineMidiTimingClip): void => {
    if (hit.pointerBeat === undefined || hit.pitch === undefined) {
        return;
    }
    const snap = getGridSnap();
    const cellStart = floorToGridCell(hit.pointerBeat, snap);
    // A cell that begins before the clip is cut at the clip start, and the note
    // ends where the cell does so it cannot overhang into the next one.
    const stampStart = Math.max(cellStart, clip.startBeat);
    commitInlineMidiNoteCreate({
        clipId: hit.clipId,
        pitch: hit.pitch,
        startBeat: resolveInlineNoteBeat(clip, stampStart),
        duration: cellStart + snap - stampStart,
        velocity: 100,
    });
};

export const handleDrawTool = (x: number, y: number, beat: number, drawDragRef: DrawDragRef): boolean => {
    const hit = hitTestClip(x, y);
    const trackId = hit?.trackId ?? hitTestTrack(y);

    if (hit?.noteId && hit.clipId) {
        // Hitting a note with draw tool: delete it (logic pro style)
        const noteId = hit.noteId;
        const clipId = hit.clipId;
        commitInlineMidiNoteDelete({ clipId, noteId });
        return true;
    }

    if (hit?.clipId && !hit.noteId) {
        const trackState = trackStore.value;
        const clip = trackState?.tracks.flatMap((time) => time.clips).find((context) => context.id === hit.clipId);
        if (clip?.isInlineEditing && clip.type === 'midi') {
            stampInlineMidiNote(hit, clip);
            return true;
        }
        // A clip already occupies the pointer: its double-click opens the clip,
        // so the press must not arm a clip draw that would stack new clips
        // before the double-click handler runs.
        selectTrack(hit.trackId);
        return true;
    }

    if (trackId) {
        const track = trackStore.value?.tracks.find((time) => time.id === trackId);
        const clipType = track?.kind === 'midi' ? 'midi' : 'audio';
        drawDragRef.current = { trackId, startBeat: Math.floor(beat), clipType };
        selectTrack(trackId);
    }
    return true;
};

// ── Automation tool ───────────────────────────────────────────────────────────

export const handleAutomationTool = (y: number, beat: number, scrollY: number, autoDragRef: AutoDragRef): boolean => {
    const trackId = hitTestTrack(y);
    if (!trackId) {
        return true;
    }

    const contentY = getContentY(y, scrollY);
    const trackHit = resolveTrackAtY(contentY);
    const value = trackHit ? valueAtTrackY(contentY, trackHit.offset, trackHit.height) : 0.5;

    // Ensure a gain lane exists on this track
    const lane = getAutomationLanes().find((length) => length.trackId === trackId && length.parameterId === 'gain');
    const point: AutomationPoint = { beat, value, curve: 'linear', tension: 0 };
    autoDragRef.current = {
        laneId: lane?.id,
        trackId,
        parameterId: 'gain',
        parameterName: 'Gain',
        points: [point],
    };
    selectTrack(trackId);
    return true;
};

// ── Auto-sub-lane paint (called before dispatching to tools when automation is visible) ──

export const tryPaintSubLane = (x: number, y: number, autoDragRef: AutoDragRef): boolean => {
    const subLaneHit = hitTestAutomationSubLane(x, y);
    if (!subLaneHit) {
        return false;
    }
    const { lane, beat, value } = subLaneHit;
    if (lane.linkedLaneId === undefined) {
        const { id, trackId, parameterId } = lane;
        autoDragRef.current = {
            inlineLane: { id, trackId, parameterId },
            points: [{ beat, value, curve: 'linear', tension: 0 }],
        };
    }
    selectTrack(lane.trackId);
    return true;
};

// ── Auto-drag move (called in mousemove when autoDragRef is active) ───────────

export const paintAutoDragPoint = (x: number, y: number, scrollY: number, autoDragRef: AutoDragRef): void => {
    const ref = autoDragRef.current;
    if (!ref) {
        return;
    }
    if ('inlineLane' in ref) {
        const hit = hitTestAutomationSubLane(x, y);
        if (
            hit &&
            hit.lane.id === ref.inlineLane.id &&
            hit.lane.trackId === ref.inlineLane.trackId &&
            hit.lane.parameterId === ref.inlineLane.parameterId &&
            hit.lane.linkedLaneId === undefined
        ) {
            appendAutoDragPoint(ref.points, hit.beat, hit.value);
        }
        return;
    }
    const view = timelineViewStore.value;
    if (!view) {
        return;
    }
    const beat = x / view.pixelsPerBeat + view.scrollX / view.pixelsPerBeat;
    const contentY = getContentY(y, scrollY);
    const trackHit = resolveTrackAtY(contentY);
    const value = trackHit ? valueAtTrackY(contentY, trackHit.offset, trackHit.height) : 0.5;
    appendAutoDragPoint(ref.points, beat, value);
};

function appendAutoDragPoint(points: AutomationPoint[], beat: number, value: number): void {
    const lastPoint = points[points.length - 1];
    if (!lastPoint || Math.abs(beat - lastPoint.beat) >= 0.1) {
        const point: AutomationPoint = { beat, value, curve: 'linear', tension: 0 };
        points.push(point);
    }
}
