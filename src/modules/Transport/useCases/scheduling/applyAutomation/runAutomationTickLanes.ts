import { type Device, type Track, resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { type AutomationLane } from '#/modules/Automation/stores';
import {
    getAutomationValueAtBeat,
    getSendAutomationBusId,
    isRecordingAutomation,
    resolveAutoMatchValue,
} from '#/modules/Automation/useCases';
import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { applyDeviceParameterLane } from './applyDeviceParameterLane';
import { applyMixerAutomationLane } from './applyMixerAutomationLane';
import { automationState } from './automationState';
import { clipContainsAutomationBeat } from './clipContainsAutomationBeat';
import { deviceAcceptsAutomationParameter } from './deviceAcceptsAutomationParameter';
import { resolveZeroSpanDuplicateTrackLanes } from './resolveZeroSpanDuplicateTrackLanes';
import { restoreAutomationBaseValue } from './restoreAutomationBaseValue';
import { retireMissingCompoundAutomation } from './retireMissingCompoundAutomation';
import { retireZeroSpanDuplicate } from './retireZeroSpanDuplicate';

import type { AutomationTick } from './beginAutomationTick';

type DeviceParameterTarget = {
    device: Device;
    paramId: string;
};

type RunDeviceLaneInput = {
    tick: AutomationTick;
    lane: AutomationLane;
    track: Track;
    clipOwnedDeviceParams: ReadonlyMap<string, string>;
    value: number;
};

type RestoreRetiredLane = (lane: AutomationLane, track: Track) => void;

function createMixerRetirement(tick: AutomationTick) {
    let gains: Map<string, AutomationLane | null> | undefined;
    let pans: Map<string, AutomationLane | null> | undefined;

    function targets(parameterId: string): Map<string, AutomationLane | null> | undefined {
        if (parameterId === 'gain') {
            gains ??= new Map();
            return gains;
        }
        if (parameterId === 'pan') {
            pans ??= new Map();
            return pans;
        }
        return undefined;
    }

    function retire(lane: AutomationLane, track: Track): void {
        if (lane.parameterId === 'gain' && track.kind === 'vca') {
            restoreBaseAtTick(tick, lane, track);
            return;
        }
        const pending = targets(lane.parameterId);
        if (!pending) {
            restoreBaseAtTick(tick, lane, track);
            return;
        }
        // Null records an actual write, including one earlier in lane order.
        if (!pending.has(lane.trackId)) {
            pending.set(lane.trackId, lane);
        }
    }

    function written(lane: AutomationLane, track: Track): void {
        if (lane.parameterId === 'gain' && track.kind === 'vca') {
            return;
        }
        targets(lane.parameterId)?.set(lane.trackId, null);
    }

    function flushTargets(pending: Map<string, AutomationLane | null> | undefined): void {
        if (!pending) {
            return;
        }
        for (const [trackId, lane] of pending) {
            const track = tick.trackIndex.get(trackId);
            if (lane && track) {
                restoreBaseAtTick(tick, lane, track);
            }
        }
    }

    function flush(): void {
        flushTargets(gains);
        flushTargets(pans);
    }

    return { retire, written, flush };
}

// A follower's material belongs to its source, resolved by the real value
// lookup below; its own empty points do not make it silent.
function hasAutomationMaterial(lane: AutomationLane): boolean {
    if (lane.points.length > 0) {
        return true;
    }
    return Boolean(lane.linkedLaneId);
}

// Two gates stop a lane driving without the project's own value changing: the
// track's automationMode going to 'off', and the lane being marked disabled.
// `enabled` is compared against `false` rather than falsy so a lane persisted
// before the flag existed (which the legacy normalizer resolves to
// `enabled: true`) still plays.
function laneTrackAllowsDrive(track: Track, lane: AutomationLane): boolean {
    if (track.automationMode === 'off') {
        return false;
    }
    return lane.enabled !== false;
}

function resolveDeviceParameterTarget(lane: AutomationLane, track: Track): DeviceParameterTarget | null {
    const deviceIndex = resolveDeviceAutomationTargetIndex(
        lane.parameterId,
        track.devices,
        deviceAcceptsAutomationParameter
    );
    if (deviceIndex < 0) {
        return null;
    }
    const device = track.devices[deviceIndex];
    const paramId = getDeviceAutomationParameterId(lane.parameterId);
    if (!device || !paramId) {
        return null;
    }
    return { device, paramId };
}

function restoreBaseAtTick(tick: AutomationTick, lane: AutomationLane, track: Track): void {
    restoreAutomationBaseValue({
        lane,
        track,
        landTime: tick.now + tick.compensationFor(lane.trackId),
        memberLandTime: (memberId) => tick.now + tick.compensationFor(memberId),
        gainAutomationTrackIds: tick.gainAutomationTrackIds,
        linkedRelease: tick.linkedReleaseFor(lane.trackId),
    });
}

function retireMissingMaterial(tick: AutomationTick, lane: AutomationLane): void {
    retireMissingCompoundAutomation({
        lane,
        track: tick.trackIndex.get(lane.trackId),
        landTime: () => tick.now + tick.compensationFor(lane.trackId),
        linkedRelease: tick.linkedReleaseFor(lane.trackId),
    });
}

function retireZeroSpanAtTick(
    tick: AutomationTick,
    lane: AutomationLane,
    track: Track,
    readsCompensatedClock: boolean
): void {
    retireZeroSpanDuplicate({
        lane,
        track,
        readsCompensatedClock,
        landTime: () => tick.now + tick.compensationFor(lane.trackId),
        linkedRelease: tick.linkedReleaseFor(lane.trackId),
    });
}

function restoreVanishedDrivingLanes(tick: AutomationTick, restore: RestoreRetiredLane): void {
    const currentLaneIds = new Set(tick.autoState.lanes.map((lane) => lane.id));
    for (const [laneId, previousLane] of automationState.drivingLanes) {
        if (currentLaneIds.has(laneId)) {
            continue;
        }
        automationState.drivingLanes.delete(laneId);
        automationState.pluginParamSlew.delete(laneId);
        const track = tick.trackIndex.get(previousLane.trackId);
        if (!track) {
            continue;
        }
        restore(previousLane, track);
    }
}

// The device parameters a clip-scoped lane owns this tick, with the
// owning lane per (device, parameter) — the last qualifying clip lane in store
// order, which is the deterministic tie-break when two clip lanes cover the
// same parameter. The convention the exports follow is the established DAW
// one: clip automation overrides track automation while the clip plays. The
// scan mirrors exactly the gates that let a clip lane reach its device write
// below, because a track lane (or a losing clip lane) must be suppressed
// precisely when the winner would have written — no more, no less.
function planClipOwnedDeviceParams(tick: AutomationTick): Map<string, string> {
    const clipOwnedDeviceParams = new Map<string, string>();
    for (const lane of tick.autoState.lanes) {
        const key = resolveClipLaneDeviceKey(tick, lane);
        if (key === null) {
            continue;
        }
        clipOwnedDeviceParams.set(key, lane.id);
    }
    return clipOwnedDeviceParams;
}

function resolveClipLaneDeviceKey(tick: AutomationTick, lane: AutomationLane): string | null {
    const clipId = lane.clipId;
    if (!clipId || !hasAutomationMaterial(lane)) {
        return null;
    }
    const track = tick.trackIndex.get(lane.trackId);
    if (!track || !laneTrackAllowsDrive(track, lane)) {
        return null;
    }
    const readBeat = tick.compensatedBeatFor(lane.trackId);
    if (!clipContainsAutomationBeat(track, clipId, readBeat)) {
        return null;
    }
    if (isRecordingAutomation(lane.trackId, lane.parameterId)) {
        return null;
    }
    const curveValue = getAutomationValueAtBeat(lane.id, readBeat);
    if (curveValue === null) {
        return null;
    }
    const target = resolveDeviceParameterTarget(lane, track);
    if (!target) {
        return null;
    }
    const targetOwner = resolveEligibleDeviceWriteTarget(target.device.id);
    if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
        return null;
    }
    return `${target.device.id}::${target.paramId}`;
}

function resolveLaneTrack(tick: AutomationTick, lane: AutomationLane, restore: RestoreRetiredLane): Track | null {
    if (!hasAutomationMaterial(lane)) {
        retireMissingMaterial(tick, lane);
        return null;
    }
    const track = tick.trackIndex.get(lane.trackId);
    if (!track) {
        automationState.drivingLanes.delete(lane.id);
        return null;
    }
    if (!laneTrackAllowsDrive(track, lane)) {
        // Skipping alone only stops *writing*: the engine holds whatever the
        // ride last pushed, stranding the parameter mid-ride. On the tick a lane
        // that was driving becomes gated, restore its manual base once and drop
        // its slew state so a later re-engage seeds cleanly instead of gliding
        // from a stale smoothed value.
        if (automationState.drivingLanes.delete(lane.id)) {
            automationState.pluginParamSlew.delete(lane.id);
            restore(lane, track);
        }
        return null;
    }
    return track;
}

function readLaneValue(
    tick: AutomationTick,
    lane: AutomationLane,
    track: Track,
    readsCompensatedClock: boolean
): number | null {
    let readBeat = tick.currentBeat;
    // Record this track's device-family read beat before any clip gating,
    // so a lane skipped below only because the compensated beat has not
    // yet reached its clip still leaves modulation the beat to agree on.
    if (readsCompensatedClock) {
        readBeat = tick.compensatedBeatFor(lane.trackId);
        tick.recordDeviceReadBeat(lane.trackId, readBeat);
    }
    if (lane.clipId) {
        if (!clipContainsAutomationBeat(track, lane.clipId, readBeat)) {
            return null;
        }
    }
    if (isRecordingAutomation(lane.trackId, lane.parameterId)) {
        return null;
    }
    const curveValue = getAutomationValueAtBeat(lane.id, readBeat);
    if (curveValue === null) {
        retireMissingMaterial(tick, lane);
        return null;
    }
    // A control released from a touch/latch ride glides back to the
    // curve over the AutoMatch time instead of being handed straight back to
    // it. With no pending release this returns the curve value unchanged.
    const autoMatch = resolveAutoMatchValue({
        trackId: lane.trackId,
        parameterId: lane.parameterId,
        automationValue: curveValue,
        nowSeconds: tick.now,
    });
    if (autoMatch.isReleaseStart) {
        // The lane was skipped for the whole ride, so its slew still holds a
        // stale pre-ride value. Drop it so the glide seeds at the released
        // value rather than easing toward it from wherever the parameter sat
        // before the user touched it.
        automationState.pluginParamSlew.delete(lane.id);
    }
    return autoMatch.value;
}

function runDeviceLane(input: RunDeviceLaneInput): void {
    const { tick, lane, track, clipOwnedDeviceParams, value } = input;
    const target = resolveDeviceParameterTarget(lane, track);
    if (!target) {
        // MIDI-FX parameters are not automation targets: the note
        // transforms (`applyTrackMidiFx`) read the stored `track.midiFx`
        // values once per clip pass, never a moving value, so a curve
        // driving one would not be audible. No picker offers these lanes
        // and the add-lane action refuses them; a lane that still arrives
        // from a persisted project writes nothing.
        return;
    }
    // While a clip-scoped lane's window covers this beat,
    // it owns the device parameter — a track-level lane (and a
    // clip lane that lost the store-order tie-break) holds its
    // tongue. The suppressed lane drops its slew state, so the
    // tick it comes back into scope it re-enters and writes its
    // held value once (the entry law) instead of gliding
    // from a stale smoothed value — exactly what the offline
    // merge splices at the ownership boundary.
    const clipOwner = clipOwnedDeviceParams.get(`${target.device.id}::${target.paramId}`);
    if (clipOwner !== undefined && clipOwner !== lane.id) {
        // The suppressed lane never reaches the writer, where the write-boundary
        // guard normally runs. Check it here first so an ineligible target skips
        // without dropping the lane's driving and slew state.
        const targetOwner = resolveEligibleDeviceWriteTarget(target.device.id);
        if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
            return;
        }
        automationState.drivingLanes.delete(lane.id);
        automationState.pluginParamSlew.delete(lane.id);
        return;
    }
    applyDeviceParameterLane({
        tick,
        lane,
        device: target.device,
        paramId: target.paramId,
        value,
    });
}

export function runAutomationTickLanes(tick: AutomationTick): void {
    const mixerRetirement = createMixerRetirement(tick);
    restoreVanishedDrivingLanes(tick, mixerRetirement.retire);
    const clipOwnedDeviceParams = planClipOwnedDeviceParams(tick);
    // Equal-scope duplicate track lanes resolve the way every export
    // family does — a lane whose curve covers no span contributes nothing to a
    // sibling with material. See resolveZeroSpanDuplicateTrackLanes.
    const zeroSpanDuplicateLaneIds = resolveZeroSpanDuplicateTrackLanes(tick.autoState.lanes, tick.trackIndex);

    for (const lane of tick.autoState.lanes) {
        const track = resolveLaneTrack(tick, lane, mixerRetirement.retire);
        if (!track) {
            continue;
        }

        // Param-family split, resolved before the clip-bounds gate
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

        // This lane's curve covers no span and an enabled sibling on the
        // same parameter carries material — the export merge gives the span to
        // the material lane, so the held duplicate stands down. Dropping the
        // driving and slew state without restoring a base is the
        // clip-suppression treatment: the winner writes this tick, and on the
        // tick the material lane goes away this lane re-enters and writes its
        // held value once (the entry law) instead of gliding from stale
        // state.
        if (zeroSpanDuplicateLaneIds.has(lane.id)) {
            retireZeroSpanAtTick(tick, lane, track, readsCompensatedClock);
            continue;
        }

        const value = readLaneValue(tick, lane, track, readsCompensatedClock);
        if (value === null) {
            continue;
        }

        // From here the lane writes its parameter, so it is driving: the gate
        // above will restore this lane's manual base on the tick it stops.
        automationState.drivingLanes.set(lane.id, lane);

        // Param-family split. `gain`, `pan`, and an existing send are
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
        // PDC delay earlier — `compensatedBeatFor(lane.trackId)` for exactly these
        // families — so the value this tick writes is the one whose audio is
        // entering the device chain right now, not the value at the playhead.
        // Offline export already schedules every family a-rate
        // (scheduleAutomationOnParam); this closes the live half, on its own clock
        // per family.
        if (
            applyMixerAutomationLane({
                lane,
                track,
                value,
                sendBusId,
                now: tick.now,
                tracks: tick.tracks,
                compensationFor: tick.compensationFor,
                gainAutomationTrackIds: tick.gainAutomationTrackIds,
            })
        ) {
            mixerRetirement.written(lane, track);
            continue;
        }
        runDeviceLane({ tick, lane, track, clipOwnedDeviceParams, value });
    }
    mixerRetirement.flush();
}
