import { resolveLinkedLane } from '#/utils/automationLaneLink';

import { type AutomationLane, type AutomationPoint } from '../../models/AutomationViewTypes';

import { automationCurveWrites } from './automationCurveWrites';
import { type ScheduleTrackAutomationInput } from './automationSchedulingContract';
import { type CompileAutomationEventsOptions } from './compileAutomationEvents';
import { type AutomationSegmentScope } from './mergeAutomationSegmentStreams';

type ResolveAutomationLaneSourceInput = {
    lane: AutomationLane;
    laneById: Map<string, AutomationLane>;
    clipBoundsById: ScheduleTrackAutomationInput['clipBoundsById'];
    projectBeatToSeconds: ScheduleTrackAutomationInput['projectBeatToSeconds'];
    resolveLaneCeiling: ScheduleTrackAutomationInput['resolveLaneCeiling'];
    regionStartSeconds: number;
    compensationDelaySec: number;
    durationSeconds: number;
    segmentFrameHorizonSeconds: ScheduleTrackAutomationInput['segmentFrameHorizonSeconds'];
    sampleRate: number;
};

/**
 * What one enabled track lane contributes to its strip or device family: the
 * active clip window and its resolved scope window, the linked source curve
 * and scale, and the compiled options every family applies.
 */
export type AutomationLaneSource = {
    lane: AutomationLane;
    scope: AutomationSegmentScope;
    points: AutomationPoint[];
    laneScale: number;
    activeWindowSeconds: { startSeconds: number; endSeconds: number } | undefined;
    clipWindowEndSeconds: number | undefined;
    clipWindowEndFrame: number | undefined;
    laneOptions: CompileAutomationEventsOptions | undefined;
    boundOptions: Pick<CompileAutomationEventsOptions, 'valueBound'>;
};

export function resolveAutomationLaneSource(input: ResolveAutomationLaneSourceInput): AutomationLaneSource | undefined {
    let activeWindowSeconds: { startSeconds: number; endSeconds: number } | undefined;
    if (input.lane.clipId) {
        const bounds = input.clipBoundsById?.get(input.lane.clipId);
        if (!bounds) {
            return undefined;
        }
        activeWindowSeconds = {
            startSeconds: input.projectBeatToSeconds(bounds.startBeat),
            endSeconds: input.projectBeatToSeconds(bounds.endBeat),
        };
    }

    // The scope window the merge resolves by (#4736): a compiled stream
    // ends at its last point (plus slew settle), not where the clip does,
    // so the window end travels with the stream — region-relative seconds
    // for the event-bound families (their conversion applies no
    // compensation), and the same `eventStreamFrame` conversion the
    // segments family's own clock uses for the segments family. That
    // clock shifts by the compensation exactly when the compile's stream
    // reaches past the region start (#4684 leaves a stream whose every
    // event sits at the region start unshifted), so a window closing
    // exactly there takes no shift either — frame 0, the terminator the
    // compile actually emitted. Every shifted clock shares the same
    // offset, so a window end and the neighboring lane's opening land on
    // the same frame. The value-independent window is also what makes
    // every target of one parameter splice at the same frames.
    let clipWindowEndSeconds: number | undefined;
    if (activeWindowSeconds) {
        clipWindowEndSeconds = activeWindowSeconds.endSeconds - input.regionStartSeconds;
    }
    const clipWindowEndFrame = automationCurveWrites.resolveClipWindowEndFrame({
        clipWindowEndSeconds,
        compensationDelaySec: input.compensationDelaySec,
        durationSeconds: input.durationSeconds,
        segmentFrameHorizonSeconds: input.segmentFrameHorizonSeconds,
        sampleRate: input.sampleRate,
    });

    // AU-3: follow linked lanes to the authoritative source (cycle-guarded,
    // linkScale accumulated) exactly as the live path does — offline
    // previously read raw `lane.points` and rendered a link-only lane silent.
    // The target (gain/pan/device) stays this lane's; values come from the
    // resolved source.
    const resolved = resolveLinkedLane(input.lane.id, (id) => input.laneById.get(id));
    if (!resolved) {
        return undefined;
    }
    const sourceLane = input.laneById.get(resolved.sourceLaneId);
    if (!sourceLane || sourceLane.points.length === 0) {
        return undefined;
    }
    // AU-3: the live path evaluates the source curve, then multiplies the
    // resolved scale into the *scalar output* once — so a bezier segment's
    // cp1.y/cp2.y are evaluated unscaled. Match it: pass the unscaled source
    // points and apply linkScale as compileAutomationEvents' affine
    // `valueScale`, never a pre-scale of point.value (which would leave
    // bezier control points unscaled and distort the curve).
    const points = sourceLane.points;
    const laneScale = resolved.scale;

    // #2538/#2539: the lane's declared range, applied where live applies it
    // to EVERY lane family — inside `getAutomationValueAtBeat`, per segment,
    // to the interpolated scalar before the link scale and before any
    // parameter-family transform. Live has no "unbounded" branch, so
    // offline has none either: before this, only the gain branch carried the
    // bound and a smooth curve overshooting a pan, send or device lane's
    // declared range printed into the bounce at a level the monitor had
    // clamped away. A parameter-family transform (`clampFaderGain`, the
    // send's [0, 1], the device law) is not this bound and never was —
    // those clamp what the strip or parameter may hold, not what the lane's
    // own points declare. `compileAutomationEvents` runs the bound per
    // segment, against the same bracketing pair live's lookup hands it.
    const valueBound = automationCurveWrites.resolveLaneValueBound(sourceLane, input.resolveLaneCeiling(sourceLane));
    let laneOptions: CompileAutomationEventsOptions | undefined;
    if (activeWindowSeconds || laneScale !== 1) {
        laneOptions = { activeWindowSeconds, valueScale: laneScale };
    }
    let boundOptions: Pick<CompileAutomationEventsOptions, 'valueBound'> = {};
    if (valueBound) {
        boundOptions = { valueBound };
    }

    return {
        lane: input.lane,
        scope: input.lane.clipId ? 'clip' : 'track',
        points,
        laneScale,
        activeWindowSeconds,
        clipWindowEndSeconds,
        clipWindowEndFrame,
        laneOptions,
        boundOptions,
    };
}
