import { type AutomationPoint } from '../../models/Automation';

import { captureLaneBaseline } from './captureLaneBaseline';
import { clearPointsInRange } from './clearPointsInRange';
import { commitGainWritePass } from './commitGainWritePass';
import { findRecordingLaneId } from './findRecordingLaneId';
import { flushPendingPoints } from './flushPendingPoints';
import { latencyCompensatedBeat } from './latencyCompensatedBeat';
import { activeRecording, pendingOwners, pendingPoints, type RecordingSession } from './recordingSessionState';
import { retireRecordingSession } from './retireRecordingSession';
import { withdrawWithheldTouchAutomation } from './withdrawWithheldTouchAutomation';

// Automation-local mode union. Mirrors Arrangement's AutomationMode;
// touch reaches this call too, and only the write/latch pair overwrites.
type PassMode = 'write' | 'latch' | 'touch';

/**
 * Append the boundary held point to the buffer, ledgering it with the owning
 * producer so the owner ledger stays index-for-index with the buffer until
 * the flush below empties both.
 */
function appendHeldPoint(
    key: string,
    points: AutomationPoint[],
    beat: number,
    value: number,
    owner: symbol | undefined
): void {
    points.push({ beat, value, curve: 'linear', tension: 0 });
    pendingOwners.get(key)?.push(owner);
}

function flushRecordedPass(key: string, mode: PassMode, boundaryRawBeat: number | null): void {
    // A loop wrap passes the pass's last raw beat; the gesture continues on
    // the next lap. Only the transport stop passes null for Touch, and that
    // gesture end is when the lane returns to the curve it started from.
    if (mode === 'touch' && boundaryRawBeat === null) {
        flushPendingPoints(key, true);
        return;
    }
    flushPendingPoints(key);
}

function prepareRecordedPass(key: string) {
    withdrawWithheldTouchAutomation(key);
    const session = activeRecording.get(key);
    if (!session) {
        return null;
    }

    const laneId = findRecordingLaneId(session);
    if (!laneId && session.lanePin) {
        retireRecordingSession(key);
        return null;
    }
    if (laneId) {
        // Write mode buffers everything until the pass ends, so its lanes reach
        // here with no baseline yet. First capture wins, so a lane already
        // baselined by an earlier release or pass keeps its true pre-session state.
        captureLaneBaseline(laneId);
    }

    return { session, laneId };
}

function heldStartBeat(session: RecordingSession, points: AutomationPoint[], mode: PassMode): number {
    const latchStartBeat = session.passWriteStartBeat ?? (points.length > 0 ? points[0]!.beat : session.startBeat);
    return mode === 'latch' ? latchStartBeat : session.startBeat;
}

function extendHeldBoundary(input: {
    key: string;
    session: RecordingSession;
    points: AutomationPoint[];
    overwrites: boolean;
    boundaryRawBeat: number | null;
}): number {
    const { key, session, points, overwrites, boundaryRawBeat } = input;
    let endBeat = points.length > 0 ? points[points.length - 1]!.beat : session.startBeat;
    if (overwrites && boundaryRawBeat !== null && session.lastValue !== null) {
        const tempo = session.tempoAtStart;
        if (tempo !== null && tempo !== undefined) {
            const boundaryBeat = latencyCompensatedBeat(
                boundaryRawBeat,
                tempo,
                session.mixLatencyAtStartSec ?? undefined
            );
            // A wrap can end on the last sample; do not synthesize a tied boundary.
            if (boundaryBeat > endBeat) {
                endBeat = boundaryBeat;
                appendHeldPoint(key, points, boundaryBeat, session.lastValue, session.recordingOwner);
            }
        }
    }
    return endBeat;
}

function commitBuiltInGainPass(input: {
    key: string;
    session: RecordingSession;
    laneId: string | null;
    mode: PassMode;
    hasRecordedSamples: boolean;
    points: AutomationPoint[];
    startBeat: number;
    endBeat: number;
}): boolean {
    const { key, session, laneId, mode, hasRecordedSamples, points, startBeat, endBeat } = input;
    const gainLaneId = session.gainWriteIdentity?.laneId ?? laneId;
    if (
        mode !== 'write' ||
        session.passMode !== 'write' ||
        !hasRecordedSamples ||
        !gainLaneId ||
        session.lanePin ||
        session.touchGesture
    ) {
        return false;
    }
    const result = commitGainWritePass({
        laneId: gainLaneId,
        trackId: session.trackId,
        points,
        startBeat,
        endBeat,
        identity: session.gainWriteIdentity,
    });
    if (result === 'unhandled') {
        return false;
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
    if (result === 'retained') {
        retireRecordingSession(key);
    }
    return true;
}

/**
 * Land one recorded pass into its lane and empty the buffer behind it.
 *
 * A "pass" is one sweep of the playhead across the recorded span. Transport stop
 * ends a pass, and so does a loop wrap — which is why this is a function rather
 * than inline in `stopAutomationRecording`. Both callers need the same steps in
 * the same order: baseline the lane before the session's first write to it,
 * clear the span the pass overwrites (write and latch replace what they pass
 * over; touch does not), then flush the buffered points through the shared RDP.
 *
 * `boundaryRawBeat` is the beat the pass actually ended at, in raw transport
 * beats: the live cursor at the stop for a transport boundary, or the pass's
 * last known raw beat at a loop wrap. Write and latch *held* their last value
 * from the final gesture through that boundary — live playback suppressed the
 * lane the whole way (`applyAutomation` skips it while the session records), so
 * the user heard the held value, not the old curve. Committing only through the
 * last buffered gesture left the old points beyond it alive, and replay jumped
 * back onto a curve the pass had silenced. The boundary extends the
 * overwritten span and lands one held-value point at it, so replay equals what
 * was heard. `null` means no boundary is known and the pass commits through its
 * last gesture alone. Touch never holds: its release returns to the curve
 * through the AutoMatch glide, which keeps its own separate behavior.
 *
 * The clear happens once per pass rather than once per recorded value: a
 * per-value clear would run a full lane re-map on every recorded value.
 */
export function commitRecordedPass(key: string, mode: PassMode, boundaryRawBeat: number | null): void {
    const prepared = prepareRecordedPass(key);
    if (prepared === null) {
        return;
    }
    const { session, laneId } = prepared;
    const overwrites = mode === 'write' || mode === 'latch';

    // A session and its buffer are created together; the pair is kept whole so
    // the held point below can land in the buffer the flush empties.
    let points = pendingPoints.get(key);
    if (!points) {
        points = [];
        pendingPoints.set(key, points);
        pendingOwners.set(key, []);
    }
    const hasRecordedSamples = points.length > 0;

    // Where the overwrite begins. Latch honors the existing curve until its
    // *first touch* of this pass — the lane is suppressed only once a gesture
    // has landed, so the span before that beat was heard from the old curve and
    // must survive. The span start lives on the session, not on the buffer: a
    // mid-pass touch release flushes the buffer empty while the writing span
    // carries on. Write replaces the whole span it traverses, from where the
    // pass began. With no gesture this pass `lastValue` is null (write never
    // touched, latch never latched) and the guards below leave the lane alone —
    // explicitly: a pass with no new gesture records nothing and clears nothing.
    const heldFromBeat = heldStartBeat(session, points, mode);
    const endBeat = extendHeldBoundary({ key, session, points, overwrites, boundaryRawBeat });
    const gainPass = {
        key,
        session,
        laneId,
        mode,
        hasRecordedSamples,
        points,
        startBeat: heldFromBeat,
        endBeat,
    };
    if (commitBuiltInGainPass(gainPass)) {
        return;
    }

    if (overwrites && laneId && session.lastValue !== null && endBeat > heldFromBeat) {
        clearPointsInRange(laneId, heldFromBeat, endBeat);
    }

    flushRecordedPass(key, mode, boundaryRawBeat);
}
