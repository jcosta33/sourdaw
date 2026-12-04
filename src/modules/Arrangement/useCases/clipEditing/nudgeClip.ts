import { restoreClipAutomationMoveState, shiftClipAutomation } from '#/modules/Automation/useCases';

import { type ClipAutomationLaneActionSnapshot } from '../../events/arrangementClipSnapshots';

import { getTrackState } from '../../repositories/track/getTrackState';
import { updateClip } from '../../repositories/track/updateClip';
import { findClipById } from '../../services/findClipById';

import { assignClipLoopAnchors } from './assignClipLoopAnchors';
import { planClipNudge } from './planClipNudge';
import { type ClipPlacement } from './readClipPlacement';

/**
 * Nudges a clip. A recorded leg passes the exact clip-scoped lanes it writes, so the points land where the
 * recording says whatever the float rounding or beat-0 clamp of a relative shift; without them the lanes
 * shift by the applied delta.
 */
export function nudgeClip(
    clipId: string,
    beats: number,
    placement?: ClipPlacement,
    automationLanes?: readonly ClipAutomationLaneActionSnapshot[]
): boolean {
    if (!Number.isFinite(beats)) {
        return false;
    }

    try {
        const state = getTrackState();
        if (state) {
            const target = findClipById({ clipId, tracks: state.tracks });
            if (target?.clip.locked) {
                return false;
            }
        }
    } catch {
        return false;
    }

    let appliedDelta = 0;
    const didWrite = updateClip(clipId, (context) => {
        if (context.locked) {
            return context;
        }
        // The nudge is a relocation, not a trim: the loop anchor moves with
        // the rectangle so the applied delta (clamped at zero) never re-derives
        // the loop window or the pass count from the new placement (#4988).
        const planned = planClipNudge(context, beats, placement);
        appliedDelta = planned.startBeat - context.startBeat;
        const placed = { ...context, startBeat: planned.startBeat, endBeat: planned.endBeat };
        assignClipLoopAnchors(placed, planned);
        return placed;
    });

    // Clip-scoped automation is stored at timeline-absolute beats and must
    // follow the rectangle. MIDI notes are stored clip-relative and follow
    // automatically — shifting them here double-moved every note (same
    // re-validation finding as moveClip, ledger M-025 family).
    if (didWrite && automationLanes) {
        return restoreClipAutomationMoveState(clipId, automationLanes);
    }
    if (didWrite && appliedDelta !== 0) {
        shiftClipAutomation(clipId, appliedDelta);
    }

    return didWrite;
}
