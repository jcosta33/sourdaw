import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import {
    acceptsExternalPluginAutomationParameter,
    clampDeviceParameterValue,
    clampExternalPluginAutomationValue,
    getAutomationDeviceDescriptor,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import {
    getCompensationDelay,
    getCurrentTime,
    holdWebFallbackDeviceParam,
    isDeviceCarriedByNativeSession,
    scheduleSendAutomation,
    scheduleTrackPan,
    scheduleTrackVcaMultiplier,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    getAutomationValueAtBeat,
    getSendAutomationBusId,
    isRecordingAutomation,
    resolveAutoMatchValue,
} from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { dbToGain, fromStereoPan } from '#/utils/audioLevelLaw';
import {
    getDeviceAutomationParameterId,
    resolveDeviceAutomationTargetIndex,
    UNRESOLVED_DEVICE_AUTOMATION_TARGET,
} from '#/utils/automationDeviceTarget';
import { resolveLinkedLane } from '#/utils/automationLaneLink';
import { AUTOMATION_SLEW_ALPHA, AUTOMATION_SLEW_EPSILON, slewStep } from '#/utils/automationSlew';

import { secondsBetweenBeats, samplesToBeat } from '../../../models/TempoMap';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { DEFAULT_TEMPO_BPM, transportStore } from '../../../stores/transportStore';
import { beatAtSecondsFromAnchor } from '../../playheadScheduler/beatAtSecondsFromAnchor';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';

import { appliedAutomationBases, clearAppliedAutomationBases } from './appliedAutomationBases';
import { clearDeviceReadBeatByTrack, deviceReadBeatByTrack } from './deviceReadBeatByTrack';
import { deviceRuntimeParameterWriters } from './deviceRuntimeParameterWriters';
import { recordAppliedAutomationWrite } from './recordAppliedAutomationWrite';
import { restoreAutomationBaseValue } from './restoreAutomationBaseValue';
import { scheduleComposedTrackGainAutomation } from './scheduleComposedTrackGainAutomation';

/**
 * Whether a lane is allowed to drive this parameter on this device.
 *
 * Key presence alone used to be the whole test, and the key is present for any
 * parameter a panel has ever written — so a lane the picker would refuse to
 * create drove the parameter at full range once it arrived from a preset, a
 * project file or a model action. The declared flag is now read here, where the
 * decision is actually made, rather than only where lanes are offered.
 *
 * An external plugin device is decided by its instance instead. Key presence
 * cannot decide it: such a device is created with an empty `parameterValues`
 * and gains a key only once something writes that parameter by hand, so this
 * rule would refuse every plugin lane until its parameter had already been
 * moved — and would then accept ids the plugin never declared, because no
 * descriptor answers for `external-plugin`.
 */
function deviceAcceptsAutomationParameter(
    device: { type: string; parameterValues: Record<string, number>; externalInstanceId?: string },
    parameterId: string
): boolean {
    if (device.externalInstanceId !== undefined) {
        return acceptsExternalPluginAutomationParameter(device.externalInstanceId, parameterId);
    }

    if (device.parameterValues[parameterId] === undefined) {
        return false;
    }

    if (!isDeviceParameterAutomatable({ deviceType: device.type, paramId: parameterId })) {
        return false;
    }
    const descriptor = getAutomationDeviceDescriptor(device.type);
    return (
        descriptor === undefined ||
        descriptor.parameters.some((parameter) => parameter.id === parameterId && parameter.automatable)
    );
}

/**
 * Hold the value about to be delivered inside the range its owner declared.
 *
 * Which side declares it is the whole of the split: a builtin device's range
 * lives in its static descriptor, and a hosted plugin instance publishes its
 * own. `clampDeviceParameterValue` reads descriptors only, so handing it an
 * external plugin device returns the value untouched — the family has no
 * descriptor to resolve — and the lane would deliver whatever the curve asked
 * for.
 */
function clampToDeclaredParameterRange(
    device: { type: string; externalInstanceId?: string },
    paramId: string,
    value: number
): number {
    if (device.externalInstanceId !== undefined) {
        return clampExternalPluginAutomationValue({
            externalInstanceId: device.externalInstanceId,
            parameterId: paramId,
            value,
        });
    }

    return clampDeviceParameterValue({ deviceType: device.type, paramId, value });
}

type SchedulerAutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

/**
 * Whether a track-level lane's curve normalizes to a single point — the
 * zero-material shape the export compile produces (sort by beat, collapse
 * same-beat points, emit the held seed, add no segment). Such a lane compiles
 * to a lone zero-length terminator covering no span, wherever its point sits.
 */
function laneCurveCoversNoSpan(points: SchedulerAutomationLane['points']): boolean {
    if (points.length === 0) {
        return false;
    }
    let firstBeat = points[0]!.beat;
    let lastBeat = firstBeat;
    for (const point of points) {
        if (point.beat < firstBeat) {
            firstBeat = point.beat;
        }
        if (point.beat > lastBeat) {
            lastBeat = point.beat;
        }
    }
    return firstBeat === lastBeat;
}

/**
 * Which export merge group a track-level lane competes under — the group key
 * `scheduleTrackAutomation` collects that lane's compiled stream into, so the
 * pre-pass sees exactly the siblings the export's merge sees.
 *
 * The export collects device-parameter streams under the *resolved* target,
 * `${deviceId}::${parameterId}`: `resolveDeviceAutomationTargetIndex` lands the
 * canonical `device-id:param` spelling and the legacy `device-type:param`
 * spelling of one target on the same device, so both compile into one merge
 * group offline. Keying live by the raw string would split them, and a
 * single-point duplicate spelled the legacy way would stand beside a material
 * sibling spelled the canonical way with neither suppressing the other — the
 * held duplicate drives flat over the sibling's ramp. So a lane whose
 * parameter resolves to a device (the same resolution the tick's write path
 * runs) groups by `${deviceId}::${paramId}`.
 *
 * The strip families have no device target: the export groups gain, pan and
 * each send pot per track+parameter (`track:${trackId}::${parameterId}`),
 * which the raw key already is, so they keep it — gain/pan/send are decided
 * before device resolution here exactly as the tick decides them before its
 * own device branch. A device spelling that resolves to no target (absent or
 * ambiguous owner) never writes from the tick path either, so it stays on the
 * raw key. A linked lane competes under its own target — the group its stream
 * is compiled under, since a follower's values come from the resolved source
 * but the target stays the follower's — while its material is read through
 * {@link resolveLinkedLane}, the same link walk the export runs before it
 * compiles the source's points into that group.
 */
function resolveTrackLaneGroupKey(lane: SchedulerAutomationLane): string {
    const rawKey = `${lane.trackId}::${lane.parameterId}`;
    if (
        lane.parameterId === 'gain' ||
        lane.parameterId === 'pan' ||
        getSendAutomationBusId(lane.parameterId) !== null
    ) {
        return rawKey;
    }
    const track = automationState.trackIndex.get(lane.trackId);
    if (!track) {
        return rawKey;
    }
    const deviceIndex = resolveDeviceAutomationTargetIndex(
        lane.parameterId,
        track.devices,
        deviceAcceptsAutomationParameter
    );
    const paramId = deviceIndex >= 0 ? getDeviceAutomationParameterId(lane.parameterId) : null;
    if (deviceIndex < 0 || !paramId) {
        return rawKey;
    }
    return `${track.devices[deviceIndex]!.id}::${paramId}`;
}

/**
 * Which track-level lanes must stand down this tick because a sibling with
 * material drives the same parameter (#4928).
 *
 * Two track-level lanes reach one parameter only through a CRDT collab merge
 * or legacy/preset data — the add-lane action folds track-level duplicates —
 * and when the later one carries a single point, every export family drops it:
 * through `mergeAutomationSegmentStreams`/`mergeAutomationEventStreams` its
 * compiled stream is a lone zero-length terminator covering no span, so it
 * contributes nothing and the material lane's curve is what plays. Live's
 * per-tick apply had no scope concept for equal-scope track lanes and played
 * the later lane flat instead. This resolves the duplicates the way the merge
 * does: a track-level lane whose curve covers no span yields to an enabled
 * sibling on the same (track, parameter) whose curve has material.
 *
 * The gates mirror the export's own lane admission (`scheduleTrackAutomation`):
 * a clip-scoped lane is the more specific scope and keeps its #4736 law; a
 * disabled lane is not in the export's collection at all, so it neither
 * suppresses nor stands down; and material is read off the resolved link
 * source's points, which is what both sides compile. Siblings are matched the
 * way the export merges its compiled streams — see
 * {@link resolveTrackLaneGroupKey}. With no material sibling the set is empty
 * and every lane applies as before — a lone single-point lane still drives, and
 * equal zero-span duplicates keep the merge's last-terminator-wins order.
 */
function resolveZeroSpanDuplicateTrackLanes(lanes: readonly SchedulerAutomationLane[]): Set<string> {
    const laneById = new Map<string, SchedulerAutomationLane>();
    for (const lane of lanes) {
        laneById.set(lane.id, lane);
    }
    const noSpanLaneIdsByGroup = new Map<string, string[]>();
    const groupsWithMaterial = new Set<string>();
    for (const lane of lanes) {
        if (lane.clipId !== undefined || lane.enabled === false) {
            continue;
        }
        const groupKey = resolveTrackLaneGroupKey(lane);
        const source = resolveLinkedLane(lane.id, (id) => laneById.get(id));
        const sourcePoints = source ? (laneById.get(source.sourceLaneId)?.points ?? []) : [];
        if (sourcePoints.length === 0) {
            continue;
        }
        if (laneCurveCoversNoSpan(sourcePoints)) {
            const groupIds = noSpanLaneIdsByGroup.get(groupKey);
            if (groupIds) {
                groupIds.push(lane.id);
            } else {
                noSpanLaneIdsByGroup.set(groupKey, [lane.id]);
            }
        } else {
            groupsWithMaterial.add(groupKey);
        }
    }
    const suppressed = new Set<string>();
    for (const [groupKey, laneIds] of noSpanLaneIdsByGroup) {
        if (!groupsWithMaterial.has(groupKey)) {
            continue;
        }
        for (const laneId of laneIds) {
            suppressed.add(laneId);
        }
    }
    return suppressed;
}

const automationState: {
    /**
     * Per-parameter exponential slew state for plugin automation. The IIR
     * coefficient (AUTOMATION_SLEW_ALPHA, 0.4), its one-tick step (slewStep)
     * and the movement below which a dispatch is not worth making
     * (AUTOMATION_SLEW_EPSILON) are the shared `#/utils/automationSlew` kernel
     * the offline render replicates for device-param parity (AU-2), and which
     * the native producer's segment conversion reads for the same reason. ~95%
     * of target reached in ~9 ticks (~90ms at 100Hz). Do not re-inline them.
     */
    pluginParamSlew: Map<string, Map<string, number>>;
    trackIndex: Map<string, NonNullable<typeof trackStore.value>['tracks'][number]>;
    /**
     * Whether each device was bypassed the last tick a lane reached it. The
     * bypassed → live edge is the one moment a carried device needs a write
     * from here (#3568): the engine discards a stamp due at a bypassed effect,
     * so a plugin that comes back would otherwise resume at its pre-bypass
     * value until the curve moved far enough to stamp again.
     */
    lastBypassed: Map<string, boolean>;
    /**
     * The scheduler discontinuity epoch observed on the previous tick. When it
     * advances (seek, loop-wrap, follow-action jump) the next apply snaps every
     * plugin-param slew to its target instead of gliding from the pre-jump value.
     */
    lastDiscontinuityEpoch: number | undefined;
    rootIdentity: string | undefined;
    schedulerGeneration: number | undefined;
    lastTrackStoreState: typeof trackStore.value | undefined;
    /**
     * Lane ids that wrote their parameter on the previous tick. The
     * driving → not-driving edge is what triggers the one-shot restore of the
     * manual base; without it a gated lane would either strand the parameter or
     * fight the UI by rewriting the base every tick.
     */
    drivingLanes: Map<string, NonNullable<typeof automationStore.value>['lanes'][number]>;
} = {
    pluginParamSlew: new Map<string, Map<string, number>>(),
    trackIndex: new Map<string, NonNullable<typeof trackStore.value>['tracks'][number]>(),
    lastBypassed: new Map<string, boolean>(),
    lastDiscontinuityEpoch: undefined,
    rootIdentity: undefined,
    schedulerGeneration: undefined,
    lastTrackStoreState: undefined,
    drivingLanes: new Map(),
};

/**
 * Whether this device has come back from bypass since the last tick a lane
 * reached it, recording what it is now for the next one.
 *
 * Reading and writing in one step is deliberate: the edge exists only between
 * two consecutive observations of the same device, so a caller that read it
 * without recording would report the same release on every following tick.
 *
 * The edge is one fact about a device per *tick*, not per lane. Consuming it
 * where each lane reaches the device would give it to whichever lane the loop
 * happened to visit first and leave every other lane on that device — a plugin
 * commonly carries several — reading a device that had never been bypassed. So
 * the tick resolves each device once and then reads that answer, which
 * `thisTick` carries.
 */
function takeBypassReleaseEdge(thisTick: Map<string, boolean>, deviceId: string, bypassed: boolean): boolean {
    const resolved = thisTick.get(deviceId);
    if (resolved !== undefined) {
        return resolved;
    }
    const released = automationState.lastBypassed.get(deviceId) === true && !bypassed;
    automationState.lastBypassed.set(deviceId, bypassed);
    thisTick.set(deviceId, released);
    return released;
}

/**
 * Drop the bypass ledger's entries for devices the new track snapshot no longer
 * holds — and only those.
 *
 * The ledger survives a replaced snapshot deliberately. `bypassDevice` commits
 * through `mapAllTracks`, so *every* bypass toggle replaces the snapshot: the
 * tick that carries an un-bypass is the tick a clear would erase the `true` the
 * release edge is measured against, and a carried plugin whose lane is sitting
 * still would hold its pre-bypass value with nothing left to restate it. The
 * map is keyed by device id, which a new snapshot does not invalidate; pruning
 * the departed ids is only what keeps it from growing across project loads.
 *
 * Runs after {@link automationState.trackIndex} is rebuilt, which is what makes
 * the index the answer to "does this snapshot still hold the device".
 */
function forgetBypassStateOfAbsentDevices(): void {
    const present = new Set<string>();
    for (const track of automationState.trackIndex.values()) {
        for (const device of track.devices) {
            present.add(device.id);
        }
    }
    for (const deviceId of automationState.lastBypassed.keys()) {
        if (!present.has(deviceId)) {
            automationState.lastBypassed.delete(deviceId);
        }
    }
}

function scheduleVcaTrackGainAutomation(input: {
    vcaTrack: Track;
    tracks: readonly Track[];
    value: number;
    minValue: number;
    now: number;
    compensationFor: (trackId: string) => number;
    gainAutomationTrackIds: Set<string>;
}): void {
    const { vcaTrack, tracks, value, minValue, now, compensationFor, gainAutomationTrackIds } = input;
    if (vcaTrack.disabled) {
        return;
    }
    const linearGain = minValue < 0 ? dbToGain(value) : value;
    for (const member of tracks) {
        if (member.kind !== 'vca' && member.vcaGroupId === vcaTrack.id) {
            scheduleTrackVcaMultiplier(member.id, linearGain, now + compensationFor(member.id));
        }
    }
    gainAutomationTrackIds.add(vcaTrack.id);
}

function applyRuntimeDeviceParameterWrite(input: {
    runtimeWriter: NonNullable<ReturnType<typeof deviceRuntimeParameterWriters.read>>;
    carried: boolean;
    released: boolean;
    moved: boolean;
    deviceId: string;
    paramId: string;
    delivered: number;
    targetOwner: { trackId: string; deviceId: string };
}): void {
    const { runtimeWriter, carried, released, moved, deviceId, paramId, delivered, targetOwner } = input;
    // A device whose module owns its runtime write (Fermenter) spells its
    // parameters differently on the engine, and its module translates them —
    // the same translation its panel applies. Runtime automation bypasses UI
    // state and persistence so the user's manual base and CRDT history remain
    // unchanged.
    const shouldWrite = carried ? released : moved;
    if (shouldWrite) {
        recordAppliedAutomationWrite(deviceId, paramId);
        runtimeWriter.write({ deviceId, paramId, value: delivered });
        return;
    }
    if (carried && moved) {
        recordAppliedAutomationWrite(deviceId, paramId);
        holdWebFallbackDeviceParam(
            targetOwner.trackId,
            targetOwner.deviceId,
            runtimeWriter.engineParameterName(paramId),
            delivered
        );
    }
}

export function applyAutomation(currentBeat: number): Set<string> {
    // Track ids whose fader gain this tick's automation composed and wrote.
    // applyVcaGains skips these so the VCA writer defers to the composed value
    // instead of racing it (see the gain branch below).
    const gainAutomationTrackIds = new Set<string>();
    // This tick's device writes, handed to applyModulationToEngine so a
    // param that is both automated and modulated combines onto the value
    // automation actually applied rather than a separately recomputed one.
    clearAppliedAutomationBases();
    // This tick's device-family read beat per track, handed to
    // applyModulationToEngine so indexAutomatedBases gates and reads on the
    // same compensated clock this pass does (#4684) instead of the raw
    // playhead beat.
    clearDeviceReadBeatByTrack();
    // Store snapshots also change for ordinary edits. Only an installed root
    // or scheduler lifetime change retires the previous runtime owner, even
    // when the incoming context temporarily has no automation state.
    const rootIdentity = captureProjectRootIdentity();
    const schedulerGeneration = schedulerSession.generation;
    if (automationState.rootIdentity !== rootIdentity || automationState.schedulerGeneration !== schedulerGeneration) {
        automationState.drivingLanes.clear();
        automationState.pluginParamSlew.clear();
        automationState.lastBypassed.clear();
    }
    automationState.rootIdentity = rootIdentity;
    automationState.schedulerGeneration = schedulerGeneration;
    // Each device's bypass-release edge, resolved on the first lane of this
    // tick that reaches it and read by every lane after that.
    const bypassReleaseEdges = new Map<string, boolean>();
    const autoState = automationStore.value;
    if (!autoState) {
        return gainAutomationTrackIds;
    }

    // A transport discontinuity (seek, loop-wrap, follow-action jump) advances
    // the scheduler's discontinuity epoch. On the first apply after it changes,
    // snap the plugin-param slew straight to the target — a jump is a jump —
    // rather than easing ~90ms from the now-stale pre-jump smoothed value.
    const currentEpoch = schedulerSession.discontinuityEpoch;
    const isDiscontinuity =
        automationState.lastDiscontinuityEpoch !== undefined && currentEpoch !== automationState.lastDiscontinuityEpoch;
    automationState.lastDiscontinuityEpoch = currentEpoch;

    // RT-5: gain/pan automation must land on the same PDC-delayed clock as the
    // clips it shapes. Read the engine clock once per tick and memoize each
    // track's compensation so every lane schedules at `now + compensation`.
    const now = getCurrentTime();
    const compensationByTrack = new Map<string, number>();
    function compensationFor(trackId: string): number {
        const cached = compensationByTrack.get(trackId);
        if (cached !== undefined) {
            return cached;
        }
        const compensation = getCompensationDelay(trackId);
        compensationByTrack.set(trackId, compensation);
        return compensation;
    }

    // #4684: the musical position whose audio is entering this track's
    // devices right now, for every lane family that writes immediately
    // instead of being scheduled ahead (see the RT-5/#4684 param-family split
    // below) — the playhead's beat minus `compensationFor(trackId)` seconds,
    // converted back to a beat through the project's tempo map.
    // `secondsBetweenBeats`/`samplesToBeat` are the map's own forward/inverse
    // pair, the same idiom `readNativeEngineCursorBeats` uses to turn a
    // seconds coordinate into a beat one — never a hand-rolled constant-tempo
    // division, which would read the wrong beat under a tempo ramp inside the
    // compensation window.
    const compensatedBeatByTrack = new Map<string, number>();
    function compensatedBeatFor(trackId: string): number {
        const cached = compensatedBeatByTrack.get(trackId);
        if (cached !== undefined) {
            return cached;
        }
        const compensation = compensationFor(trackId);
        let beat = currentBeat;
        if (compensation > 0) {
            const changes = tempoMapStore.value?.changes ?? [];
            const defaultTempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
            const currentSeconds = secondsBetweenBeats(changes, 0, currentBeat, defaultTempo);
            // Before the arrangement start reads the start value — the same
            // held-value boundary `getAutomationValueAtBeat` and the offline
            // compiler (`compileAutomationEvents`) both hold at their own
            // edges. Bounded above by `currentBeat`: this clock only ever
            // looks backward from the playhead.
            //
            // On a landing (play/resume, seek while playing, follow-action
            // jump) the window's own first beat is what `scheduleAudioClips.ts`
            // starts, one compensation D after the landing — so the audio
            // entering the devices from that instant onward is the window
            // advancing on the compensated clock, which is this read. Across a
            // loop wrap the first D feeds the dying pass's tail instead
            // (#4784): the fence spares it past the seam, and the mapped read
            // below follows it back across the region rather than naming the
            // pre-loop beats nothing plays.
            //
            // The region gate below reads the UNCLAMPED compensated read: the
            // clamp's floor is beat 0, so a region that begins at the
            // arrangement origin (loopStart 0) would never see a clamped beat
            // below loopStart and the wrap-back could not engage (#4784
            // review). Above zero the clamp only moves negative reads to the
            // same side of the gate, so the unclamped comparison admits
            // exactly the set the clamped one did, plus the origin region.
            const unclampedBeat = samplesToBeat(changes, currentSeconds - compensation, defaultTempo, 1);
            beat = Math.min(currentBeat, Math.max(0, unclampedBeat));
            const region = transportStore.value;
            const seamAudioTime = schedulerSession.lastLoopSeamAudioTime;
            const secondsSinceSeam = seamAudioTime === null ? Infinity : now - seamAudioTime;
            if (
                region?.isLooping === true &&
                seamAudioTime !== null &&
                secondsSinceSeam >= 0 &&
                secondsSinceSeam < compensation &&
                currentBeat >= region.loopStart &&
                unclampedBeat < region.loopStart
            ) {
                // The dying pass died on the seam at loopEnd, and the chain
                // entry sits `compensation` behind the clock, so the material
                // the track is fed is the tail that many seconds before
                // loopEnd — mapped through the same integration the seam model
                // uses (`beatAtSecondsFromAnchor` over the map), never a
                // beat-space region-span addition, which reads the wrong beat
                // once a tempo change sits inside the region.
                beat = beatAtSecondsFromAnchor(
                    changes,
                    region.loopEnd,
                    now - seamAudioTime - compensation,
                    defaultTempo
                );
            }
        }
        compensatedBeatByTrack.set(trackId, beat);
        return beat;
    }

    const trackState = trackStore.value;
    const tracks = trackState?.tracks;

    // A same-owner immutable edit keeps driving receipts so Off/removal can
    // restore the latest persisted base. Retain the existing snapshot slew
    // reset and bypass pruning independently of runtime ownership.
    const trackSnapshotReplaced =
        automationState.lastTrackStoreState !== undefined && automationState.lastTrackStoreState !== trackState;
    if (trackSnapshotReplaced) {
        automationState.pluginParamSlew.clear();
    }
    automationState.lastTrackStoreState = trackState;

    automationState.trackIndex.clear();
    if (tracks) {
        for (const time of tracks) {
            automationState.trackIndex.set(time.id, time);
        }
        // #4790: seed every track whose device chain sits behind a PDC delay,
        // lane or no lane. The lane loop below records read beats only for
        // tracks that own a device-family lane, so a lane-less compensated
        // track had no entry and `applyModulationToEngine` evaluated its
        // modulators on that track at the raw playhead — an LFO with no
        // automation beneath it ran D beats ahead of the audio it shapes.
        // `compensatedBeatFor` memoizes per tick, so tracks the lane loop also
        // covers set the same value twice rather than recompute it.
        for (const track of tracks) {
            if (compensationFor(track.id) > 0) {
                deviceReadBeatByTrack.set(track.id, compensatedBeatFor(track.id));
            }
        }
    }
    if (trackSnapshotReplaced) {
        forgetBypassStateOfAbsentDevices();
    }

    const currentLaneIds = new Set(autoState.lanes.map((lane) => lane.id));
    for (const [laneId, previousLane] of automationState.drivingLanes) {
        if (currentLaneIds.has(laneId)) {
            continue;
        }
        automationState.drivingLanes.delete(laneId);
        automationState.pluginParamSlew.delete(laneId);
        const track = automationState.trackIndex.get(previousLane.trackId);
        if (track) {
            restoreAutomationBaseValue({
                lane: previousLane,
                track,
                landTime: now + compensationFor(previousLane.trackId),
            });
        }
    }

    // #4736: the device parameters a clip-scoped lane owns this tick, with
    // the owning lane per (device, parameter) — the last qualifying clip lane
    // in store order, which is the deterministic tie-break when two clip
    // lanes cover the same parameter. The convention the exports follow is
    // the established DAW one: clip automation overrides track automation
    // while the clip plays. The scan mirrors exactly the gates that let a
    // clip lane reach its device write below, because a track lane (or a
    // losing clip lane) must be suppressed precisely when the winner would
    // have written — no more, no less.
    const clipOwnedDeviceParams = new Map<string, string>();
    for (const lane of autoState.lanes) {
        if (!lane.clipId || (lane.points.length === 0 && !lane.linkedLaneId)) {
            continue;
        }
        const track = automationState.trackIndex.get(lane.trackId);
        if (!track || track.automationMode === 'off' || lane.enabled === false) {
            continue;
        }
        const readBeat = compensatedBeatFor(lane.trackId);
        const clip = track.clips.find((context) => context.id === lane.clipId);
        if (!clip || readBeat < clip.startBeat || readBeat > clip.endBeat) {
            continue;
        }
        if (isRecordingAutomation(lane.trackId, lane.parameterId)) {
            continue;
        }
        const curveValue = getAutomationValueAtBeat(lane.id, readBeat);
        if (curveValue === null) {
            continue;
        }
        const deviceIndex = resolveDeviceAutomationTargetIndex(
            lane.parameterId,
            track.devices,
            deviceAcceptsAutomationParameter
        );
        if (deviceIndex < 0) {
            continue;
        }
        const device = track.devices[deviceIndex]!;
        const paramId = getDeviceAutomationParameterId(lane.parameterId);
        if (!paramId) {
            continue;
        }
        const targetOwner = resolveEligibleDeviceWriteTarget(device.id);
        if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
            continue;
        }
        clipOwnedDeviceParams.set(`${device.id}::${paramId}`, lane.id);
    }

    // #4928: equal-scope duplicate track lanes resolve the way every export
    // family does — a lane whose curve covers no span contributes nothing to a
    // sibling with material. See resolveZeroSpanDuplicateTrackLanes.
    const zeroSpanDuplicateLaneIds = resolveZeroSpanDuplicateTrackLanes(autoState.lanes);

    for (const lane of autoState.lanes) {
        // A follower's material belongs to its source, resolved by the real
        // value lookup below; its own empty points do not make it silent.
        if (lane.points.length === 0 && !lane.linkedLaneId) {
            continue;
        }

        const track = automationState.trackIndex.get(lane.trackId);
        if (!track) {
            automationState.drivingLanes.delete(lane.id);
            continue;
        }

        // Two gates stop a lane driving without the project's own
        // value changing: the track's automationMode going to 'off', and the
        // lane being marked disabled. `enabled` is compared against `false`
        // rather than falsy so a lane persisted before the flag existed (which
        // the legacy normalizer resolves to `enabled: true`) still plays.
        //
        // Skipping alone only stops *writing*: the engine holds whatever the
        // ride last pushed, stranding the parameter mid-ride. On the tick a lane
        // that was driving becomes gated, restore its manual base once and drop
        // its slew state so a later re-engage seeds cleanly instead of gliding
        // from a stale smoothed value.
        if (track.automationMode === 'off' || lane.enabled === false) {
            if (automationState.drivingLanes.delete(lane.id)) {
                automationState.pluginParamSlew.delete(lane.id);
                restoreAutomationBaseValue({
                    lane,
                    track,
                    landTime: now + compensationFor(lane.trackId),
                });
            }
            continue;
        }

        // #4928: this lane's curve covers no span and an enabled sibling on the
        // same parameter carries material — the export merge gives the span to
        // the material lane, so the held duplicate stands down. Dropping the
        // driving and slew state without restoring a base is the
        // clip-suppression treatment: the winner writes this tick, and on the
        // tick the material lane goes away this lane re-enters and writes its
        // held value once (the #4741 entry law) instead of gliding from stale
        // state.
        if (zeroSpanDuplicateLaneIds.has(lane.id)) {
            automationState.drivingLanes.delete(lane.id);
            automationState.pluginParamSlew.delete(lane.id);
            continue;
        }

        // RT-5/#4684 param-family split, resolved before the clip-bounds gate
        // below so the gate and the curve read agree on one beat for this
        // lane. `gain`, `pan` and an existing send are the AudioParam-backed
        // families scheduled ahead at `now + compensationFor` (further down);
        // they keep reading the playhead's own `currentBeat`, unchanged.
        // Every other lane — device parameters and Fermenter runtime
        // parameters — writes immediately rather than being scheduled ahead,
        // so it reads `compensatedBeatFor`: the beat whose audio is entering
        // the device chain right now, one PDC delay behind the playhead.
        const sendBusId = getSendAutomationBusId(lane.parameterId);
        const readsCompensatedClock = lane.parameterId !== 'gain' && lane.parameterId !== 'pan' && sendBusId === null;
        const readBeat = readsCompensatedClock ? compensatedBeatFor(lane.trackId) : currentBeat;
        // Record this track's device-family read beat before any clip gating,
        // so a lane skipped below only because the compensated beat has not
        // yet reached its clip still leaves modulation the beat to agree on
        // (#4684) — see deviceReadBeatByTrack.ts.
        if (readsCompensatedClock) {
            deviceReadBeatByTrack.set(lane.trackId, readBeat);
        }

        if (lane.clipId) {
            const clip = track.clips.find((context) => context.id === lane.clipId);
            if (!clip || readBeat < clip.startBeat || readBeat > clip.endBeat) {
                continue;
            }
        }

        if (isRecordingAutomation(lane.trackId, lane.parameterId)) {
            continue;
        }

        const curveValue = getAutomationValueAtBeat(lane.id, readBeat);
        if (curveValue === null) {
            continue;
        }

        // A control released from a touch/latch ride glides back to the
        // curve over the AutoMatch time instead of being handed straight back to
        // it. With no pending release this returns the curve value unchanged.
        const autoMatch = resolveAutoMatchValue({
            trackId: lane.trackId,
            parameterId: lane.parameterId,
            automationValue: curveValue,
            nowSeconds: now,
        });
        const value = autoMatch.value;
        if (autoMatch.isReleaseStart) {
            // The lane was skipped for the whole ride, so its slew still holds a
            // stale pre-ride value. Drop it so the glide seeds at the released
            // value rather than easing toward it from wherever the parameter sat
            // before the user touched it.
            automationState.pluginParamSlew.delete(lane.id);
        }

        // From here the lane writes its parameter, so it is driving: the gate
        // above will restore this lane's manual base on the tick it stops.
        automationState.drivingLanes.set(lane.id, lane);

        // RT-5/#4684 param-family split. `gain`, `pan`, and an existing send are
        // backed by native AudioParams (fader GainNode.gain / StereoPannerNode.pan /
        // send GainNode.gain), so they adopt sample-accurate, PDC-aligned
        // scheduling: the value lands at `getCurrentTime() +
        // getCompensationDelay(track)` — the same delayed clock scheduleAudioClips
        // places the compensated audio on — and ramps a-rate instead of stepping
        // at the tick grid; they read `currentBeat`, the playhead's own position.
        // Device params (below) and Fermenter runtime params reach
        // their DSP through worklet MessagePort writes (updateDeviceParam /
        // applyFermenterRuntimeParam), which apply on the next
        // render block and cannot be JS-scheduled a-rate here, so they cannot be
        // delayed the way the AudioParam families are. Instead they are read one
        // PDC delay earlier — `readBeat` above is `compensatedBeatFor(lane.trackId)`
        // for exactly these families — so the value this tick writes is the one
        // whose audio is entering the device chain right now, not the value at the
        // playhead. Offline export already schedules every family a-rate
        // (scheduleAutomationOnParam); this closes the live half, on its own clock
        // per family.
        if (lane.parameterId === 'gain') {
            if (track.kind === 'vca') {
                scheduleVcaTrackGainAutomation({
                    vcaTrack: track,
                    tracks: tracks ?? [],
                    value,
                    minValue: lane.minValue,
                    now,
                    compensationFor,
                    gainAutomationTrackIds,
                });
            } else {
                scheduleComposedTrackGainAutomation({
                    trackId: lane.trackId,
                    vcaGroupId: track.vcaGroupId,
                    value,
                    minValue: lane.minValue,
                    time: now + compensationFor(lane.trackId),
                });
                gainAutomationTrackIds.add(lane.trackId);
            }
        } else if (lane.parameterId === 'pan') {
            scheduleTrackPan(lane.trackId, fromStereoPan(value), now + compensationFor(lane.trackId));
        } else {
            if (sendBusId !== null) {
                const send = track.sends.find((candidate) => candidate.busId === sendBusId);
                if (send) {
                    scheduleSendAutomation(lane.trackId, sendBusId, value, now + compensationFor(lane.trackId));
                }
                continue;
            }
            let laneSlew = automationState.pluginParamSlew.get(lane.id);

            const deviceIndex = resolveDeviceAutomationTargetIndex(
                lane.parameterId,
                track.devices,
                deviceAcceptsAutomationParameter
            );

            if (deviceIndex >= 0) {
                const device = track.devices[deviceIndex]!;
                const paramId = getDeviceAutomationParameterId(lane.parameterId);
                if (!paramId) {
                    continue;
                }
                const targetOwner = resolveEligibleDeviceWriteTarget(device.id);
                if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
                    continue;
                }
                // #4736: while a clip-scoped lane's window covers this beat,
                // it owns the device parameter — a track-level lane (and a
                // clip lane that lost the store-order tie-break) holds its
                // tongue. The suppressed lane drops its slew state, so the
                // tick it comes back into scope it re-enters and writes its
                // held value once (the #4741 entry law) instead of gliding
                // from a stale smoothed value — exactly what the offline
                // merge splices at the ownership boundary.
                const clipOwner = clipOwnedDeviceParams.get(`${device.id}::${paramId}`);
                if (clipOwner !== undefined && clipOwner !== lane.id) {
                    automationState.drivingLanes.delete(lane.id);
                    automationState.pluginParamSlew.delete(lane.id);
                    continue;
                }
                if (!laneSlew) {
                    laneSlew = new Map<string, number>();
                    automationState.pluginParamSlew.set(lane.id, laneSlew);
                }

                // #4741: the first tick a lane drives this device — entering
                // its scope on a clip-window opening, or the first tick after
                // load — has no previous value to glide from, so seeding it
                // from the target and gating on movement would write nothing:
                // a flat lane would sit on the manual value for ever. The
                // entry tick snaps to the target and writes it once, matching
                // the offline slew, whose first sample is the compiled
                // stream's opening value.
                const previousSlew = laneSlew.get(device.id);
                const enteredLaneScope = previousSlew === undefined;
                const seed = previousSlew ?? value;
                const slewed =
                    isDiscontinuity || enteredLaneScope ? value : slewStep(seed, value, AUTOMATION_SLEW_ALPHA);
                // Lane data is validated on load only for finiteness and
                // `maxValue >= minValue` — never against what it drives — so a
                // stored curve can ask for anything, and a linked lane applies
                // its scale *after* `getAutomationValueAtBeat` clamped to the
                // lane range, so even a well-formed lane can hand this a value
                // outside it. The declared range binds here just as it does on a
                // direct write: the descriptor's for a builtin device, the
                // instance's own published bounds for a hosted plugin.
                const smoothed = clampToDeclaredParameterRange(device, paramId, slewed);
                // The slew state stays in the *continuous* domain deliberately.
                // A parameter the descriptor declares `int`/`bool`/`choice` may
                // only be delivered as an integer, but rounding the value the
                // filter feeds itself puts a dead zone in the recurrence — at
                // α = 0.4, `slewStep(5, 6)` is 5.4, which rounds back to 5 for
                // ever — so a ride to engine index 6 would stall at 5. Filter
                // continuously, quantise once on the way out.
                laneSlew.set(device.id, smoothed);
                const delivered = quantiseDeviceParameterValue({
                    deviceType: device.type,
                    paramId,
                    value: smoothed,
                });
                // Record the applied value even when the dispatch below
                // is suppressed as sub-epsilon — the engine still holds this
                // value (within epsilon), so it is the correct base for the
                // modulation write that follows in this same tick. It is the
                // *delivered* value that is recorded: that is what the engine
                // actually holds once the parameter is stepped.
                let appliedByParameter = appliedAutomationBases.get(device.id);
                if (!appliedByParameter) {
                    appliedByParameter = new Map<string, number>();
                    appliedAutomationBases.set(device.id, appliedByParameter);
                }
                appliedByParameter.set(paramId, delivered);
                // A stepped parameter's filter keeps moving long after the
                // delivered integer has stopped changing, so the sub-epsilon
                // gate alone would re-send an identical index to the worklet on
                // every tick of the glide. Suppressing a repeat is the same rule
                // the epsilon gate already states — do not write a value the
                // engine is already holding — read on the delivered domain. For
                // a `float` parameter `delivered === smoothed` and
                // `previousDelivered === prev`, so this changes nothing there.
                //
                // Known cost, deliberately accepted: this widens the window in
                // which a *foreign* write to the same parameter goes
                // un-re-asserted. The slew cannot strand a value — at α = 0.4 it
                // clears AUTOMATION_SLEW_EPSILON within two ticks of any real movement — but
                // `pluginParamSlew` is only dropped on a gate edge or an
                // AutoMatch release, never on a device reload or a bypass
                // toggle, so on a slow ramp across an index a value another
                // writer clobbered can stay clobbered for roughly a second
                // rather than ~10 ms. Closing that means clearing the slew on
                // those two events, which is a scheduler-lifecycle change and
                // not part of this one.
                const previousDelivered = quantiseDeviceParameterValue({
                    deviceType: device.type,
                    paramId,
                    value: seed,
                });
                const moved =
                    isDiscontinuity ||
                    enteredLaneScope ||
                    (Math.abs(smoothed - seed) > AUTOMATION_SLEW_EPSILON && delivered !== previousDelivered);
                const released = takeBypassReleaseEdge(bypassReleaseEdges, device.id, device.bypassed);
                // A device the native session carries has its parameters
                // stamped on the audio thread from the engine's own queue,
                // block-accurately and ahead of the playhead — a hosted plugin
                // (#3568) and a built-in the engine builds a body for (#3893)
                // alike. Sending the same parameter down the full door as well
                // would double-drive that one body, and the tick-grid write
                // would land late enough to undo a stamp that was already
                // correct.
                //
                // The release from bypass is the one write a carried device
                // still owes, and it is forced past the gate above: the engine
                // discards a stamp due at a bypassed effect, so the body
                // resumes holding whatever it held before, and the curve may sit
                // still for a long time before it stamps again. Renderer IPC is
                // ordered, so this write lands after the bypass release itself.
                //
                // A carried built-in owes one more thing than a hosted plugin
                // does: its Web Audio node is the strip's fallback carrier the
                // moment Stop reopens the gate, so `holdWebFallbackDeviceParam`
                // keeps that node on the curve while the engine owns the sound.
                // It writes nothing for a hosted plugin, whose Web Audio path is
                // IPC to the very instance being stamped.
                const carried = isDeviceCarriedByNativeSession(lane.trackId, device.id, 'signal-path');
                const runtimeWriter = deviceRuntimeParameterWriters.read('applyAutomation', device.type);
                if (runtimeWriter !== null) {
                    applyRuntimeDeviceParameterWrite({
                        runtimeWriter,
                        carried,
                        released,
                        moved,
                        deviceId: device.id,
                        paramId,
                        delivered,
                        targetOwner,
                    });
                    continue;
                }
                if (carried ? released : moved) {
                    recordAppliedAutomationWrite(device.id, paramId);
                    updateDeviceParam(targetOwner.trackId, targetOwner.deviceId, paramId, delivered);
                } else if (carried && moved) {
                    recordAppliedAutomationWrite(device.id, paramId);
                    holdWebFallbackDeviceParam(targetOwner.trackId, targetOwner.deviceId, paramId, delivered);
                }
                continue;
            }
            if (deviceIndex === UNRESOLVED_DEVICE_AUTOMATION_TARGET) {
                continue;
            }

            // MIDI-FX parameters are not automation targets (#4789): the note
            // transforms (`applyTrackMidiFx`) read the stored `track.midiFx`
            // values once per clip pass, never a moving value, so a curve
            // driving one would not be audible. No picker offers these lanes
            // and the add-lane action refuses them; a lane that still arrives
            // from a persisted project writes nothing.
        }
    }

    return gainAutomationTrackIds;
}
