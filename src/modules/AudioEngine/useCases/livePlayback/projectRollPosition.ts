/**
 * Where a session that joins an already-rolling transport has to roll from,
 * given how long its start took (#3577).
 *
 * This is the `rolling` join's arithmetic, not every start's. A session start
 * is not instant: the probe, the topology batch, the plugin re-bind, the
 * transport maps and the MIDI arm are each an awaited bridge round trip. A
 * caller that held the Web Audio transport for the session's answer has left
 * nothing to catch up to, and its engine rolls at the position it parked at. A
 * caller that could not hold — the mid-play re-arm, whose transport has been
 * sounding throughout — left Web Audio rolling across every one of those round
 * trips. Rolling its engine at the position the start was asked for would put
 * it behind what the listener is already hearing, and the position feed would
 * pull the cursor back with it the moment the session took the carried strips
 * over. So that roll is aimed at where Web Audio has reached by the time the
 * command is sent, and the elapsed time is what this computes.
 *
 * ── The clock is the audio context's ──────────────────────────────────────
 *
 * `startPlayheadScheduler` integrates `AudioContext.currentTime` to advance the
 * playhead, so that clock is the one that placed every frame of Web Audio
 * material this session is catching up to. Measuring the start against
 * `performance.now()` or `Date.now()` would compare two clocks that are free to
 * drift, and the drift would land as an offset between the two engines — which
 * is the very thing being removed.
 *
 * ── The elapsed time is clamped at zero ───────────────────────────────────
 *
 * A suspended context's clock does not advance, and the play gesture's resume
 * is fired rather than awaited, so `now` can read the same value the anchor
 * did — or, if the context was replaced under the start, an earlier one. A
 * negative elapsed time would roll the engine *behind* the gesture position and
 * repeat audio Web Audio has already sounded, so the clamp makes a stalled or
 * reset clock mean "no time passed" rather than "time ran backwards".
 *
 * ── A projection that crosses the loop end wraps ──────────────────────────
 *
 * Web Audio wraps at the seam while the session is starting, so a projection
 * that has crossed the loop end describes a playhead that is already back
 * inside the region; rolling the engine past the end would put the two carriers
 * a whole loop apart. The wrap mirrors the scheduler's own
 * (`startPlayheadScheduler.ts`: `loopStart + ((newPosition - loopStart) %
 * loopLength)`) so both engines land on the same seam arithmetic rather than on
 * two roundings of it.
 *
 * A position that already stands at or past the loop end plays straight
 * through, untouched: that is the engine's stated meaning of a locate past the
 * loop end (`repositionNativeLiveGraphSession.ts`), and the region cannot pull
 * a playhead into itself that never entered it.
 *
 * ── The fold is on whole frames ───────────────────────────────────────────
 *
 * The engine rolls from a whole frame and loops on the region's rounded
 * frames, and the chase the roll carries is folded at the frame it lands on.
 * So the projection becomes a frame once, is compared with and folded over the
 * region's frames, and is returned as that frame's seconds: a projection a
 * float step short of the loop end is not left a frame behind the seam.
 */

import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { secondsToFrames } from './secondsToFrames';

export type RollProjectionInput = Readonly<{
    /** Where the transport stood when this session was asked for, on the engine's clock. */
    positionSeconds: number;
    /** The context clock reading taken with {@link positionSeconds}. */
    anchoredAtContextSeconds: number;
    /** The context clock reading taken as the roll is about to be sent. */
    nowContextSeconds: number;
    /** The region this session's maps installed, as requested. */
    loopRegion: EngineLoopRegion | null;
    /** Whether the engine answered that it will actually wrap at that region. */
    loopEnabled: boolean;
    /** The engine's rate, whose whole frames the roll lands on. */
    sampleRate: number;
}>;

export function projectRollPosition(input: RollProjectionInput): number {
    const elapsedSeconds = Math.max(input.nowContextSeconds - input.anchoredAtContextSeconds, 0);
    const projectedFrame = secondsToFrames(input.positionSeconds + elapsedSeconds, input.sampleRate);
    return foldIntoLoop(input, projectedFrame) / input.sampleRate;
}

function foldIntoLoop(input: RollProjectionInput, projectedFrame: number): number {
    const region = input.loopRegion;
    if (!input.loopEnabled || region === null) {
        return projectedFrame;
    }
    const startFrame = secondsToFrames(region.startSeconds, input.sampleRate);
    const endFrame = secondsToFrames(region.endSeconds, input.sampleRate);
    const lengthFrames = endFrame - startFrame;
    if (lengthFrames <= 0) {
        return projectedFrame;
    }
    if (secondsToFrames(input.positionSeconds, input.sampleRate) >= endFrame) {
        return projectedFrame;
    }
    if (projectedFrame < endFrame) {
        return projectedFrame;
    }
    return startFrame + ((projectedFrame - startFrame) % lengthFrames);
}
