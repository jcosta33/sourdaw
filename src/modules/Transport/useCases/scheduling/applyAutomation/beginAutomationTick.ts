import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getCompensationDelay, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { readActiveModulationValue } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { type TempoChange, samplesToBeat, secondsBetweenBeats } from '../../../models/TempoMap';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { DEFAULT_TEMPO_BPM, transportStore } from '../../../stores/transportStore';
import { beatAtSecondsFromAnchor } from '../../playheadScheduler/beatAtSecondsFromAnchor';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';

import { clearAppliedAutomationBases, reassertedModulationLeaves } from './appliedAutomationBases';
import { automationState } from './automationState';
import { clearDeviceReadBeatByTrack, deviceReadBeatByTrack } from './deviceReadBeatByTrack';
import { readAppliedAutomationValue } from './readAppliedAutomationValue';

import type { LinkedAutomationRelease } from './LinkedAutomationRelease';

type AutomationReadClock = {
    compensationFor(trackId: string): number;
    compensatedBeatFor(trackId: string): number;
};

type LinkedRestoreCoordinator = {
    linkedReleaseFor(trackId: string): LinkedAutomationRelease;
    flushLinkedRestores(): void;
};

type CompensatedBeatReadInput = {
    currentBeat: number;
    now: number;
    compensation: number;
};

type LoopSeamBeatInput = CompensatedBeatReadInput & {
    changes: readonly TempoChange[];
    defaultTempo: number;
    unclampedBeat: number;
};

export type BeginAutomationTickInput = {
    currentBeat: number;
    gainAutomationTrackIds: Set<string>;
};

export type AutomationTick = {
    autoState: NonNullable<typeof automationStore.value>;
    currentBeat: number;
    tracks: readonly Track[] | undefined;
    now: number;
    gainAutomationTrackIds: Set<string>;
    isDiscontinuity: boolean;
    trackIndex: typeof automationState.trackIndex;
    compensationFor(trackId: string): number;
    compensatedBeatFor(trackId: string): number;
    recordDeviceReadBeat(trackId: string, beat: number): void;
    takeBypassReleaseEdge(deviceId: string, bypassed: boolean): boolean;
    linkedReleaseFor(trackId: string): LinkedAutomationRelease;
    flushLinkedRestores(): void;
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
function takeBypassEdge(thisTick: Map<string, boolean>, deviceId: string, bypassed: boolean): boolean {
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

/**
 * A transport discontinuity (seek, loop-wrap, follow-action jump) advances
 * the scheduler's discontinuity epoch. On the first apply after it changes,
 * snap the plugin-param slew straight to the target — a jump is a jump —
 * rather than easing ~90ms from the now-stale pre-jump smoothed value.
 */
function takeDiscontinuityFlag(): boolean {
    const currentEpoch = schedulerSession.discontinuityEpoch;
    const isDiscontinuity =
        automationState.lastDiscontinuityEpoch !== undefined && currentEpoch !== automationState.lastDiscontinuityEpoch;
    automationState.lastDiscontinuityEpoch = currentEpoch;
    return isDiscontinuity;
}

function readLoopSeamBeat(input: LoopSeamBeatInput): number | undefined {
    const { currentBeat, now, compensation, changes, defaultTempo, unclampedBeat } = input;
    const region = transportStore.value;
    const seamAudioTime = schedulerSession.lastLoopSeamAudioTime;
    if (region === undefined || region.isLooping !== true) {
        return undefined;
    }
    if (seamAudioTime === null) {
        return undefined;
    }
    const secondsSinceSeam = now - seamAudioTime;
    if (secondsSinceSeam < 0) {
        return undefined;
    }
    if (secondsSinceSeam >= compensation) {
        return undefined;
    }
    if (currentBeat < region.loopStart) {
        return undefined;
    }
    if (unclampedBeat >= region.loopStart) {
        return undefined;
    }
    // The dying pass died on the seam at loopEnd, and the chain entry sits
    // `compensation` behind the clock, so the material the track is fed is the
    // tail that many seconds before loopEnd — mapped through the same
    // integration the seam model uses (`beatAtSecondsFromAnchor` over the map),
    // never a beat-space region-span addition, which reads the wrong beat once
    // a tempo change sits inside the region.
    return beatAtSecondsFromAnchor(changes, region.loopEnd, now - seamAudioTime - compensation, defaultTempo);
}

function readCompensatedBeat({ currentBeat, now, compensation }: CompensatedBeatReadInput): number {
    const changes = tempoMapStore.value?.changes ?? [];
    const defaultTempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
    const currentSeconds = secondsBetweenBeats(changes, 0, currentBeat, defaultTempo);
    // Before the arrangement start reads the start value — the same held-value
    // boundary `getAutomationValueAtBeat` and the offline compiler
    // (`compileAutomationEvents`) both hold at their own edges. Bounded above
    // by `currentBeat`: this clock only ever looks backward from the playhead.
    //
    // On a landing (play/resume, seek while playing, follow-action jump) the
    // window's own first beat is what `scheduleAudioClips.ts` starts, one
    // compensation D after the landing — so the audio entering the devices from
    // that instant onward is the window advancing on the compensated clock,
    // which is this read. Across a loop wrap the first D feeds the dying pass's
    // tail instead (#4784): the fence spares it past the seam, and the mapped
    // read below follows it back across the region rather than naming the
    // pre-loop beats nothing plays.
    //
    // The region gate below reads the UNCLAMPED compensated read: the clamp's
    // floor is beat 0, so a region that begins at the arrangement origin
    // (loopStart 0) would never see a clamped beat below loopStart and the
    // wrap-back could not engage (#4784 review). Above zero the clamp only
    // moves negative reads to the same side of the gate, so the unclamped
    // comparison admits exactly the set the clamped one did, plus the origin
    // region.
    const unclampedBeat = samplesToBeat(changes, currentSeconds - compensation, defaultTempo, 1);
    const clampedBeat = Math.min(currentBeat, Math.max(0, unclampedBeat));
    const seamBeat = readLoopSeamBeat({ currentBeat, now, compensation, changes, defaultTempo, unclampedBeat });
    if (seamBeat !== undefined) {
        return seamBeat;
    }
    return clampedBeat;
}

function createAutomationClock(currentBeat: number, now: number): AutomationReadClock {
    // RT-5: gain/pan automation must land on the same PDC-delayed clock as the
    // clips it shapes. Read the engine clock once per tick and memoize each
    // track's compensation so every lane schedules at `now + compensation`.
    const compensationByTrack = new Map<string, number>();
    const livePass = { livePass: true } as const;
    function compensationFor(trackId: string): number {
        const cached = compensationByTrack.get(trackId);
        if (cached !== undefined) {
            return cached;
        }
        const compensation = getCompensationDelay(trackId, undefined, undefined, livePass);
        compensationByTrack.set(trackId, compensation);
        return compensation;
    }

    // #4684: the musical position whose audio is entering this track's
    // devices right now, for every lane family that writes immediately
    // instead of being scheduled ahead (see the RT-5/#4684 param-family split
    // in runAutomationTickLanes) — the playhead's beat minus
    // `compensationFor(trackId)` seconds, converted back to a beat through the
    // project's tempo map.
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
            beat = readCompensatedBeat({ currentBeat, now, compensation });
        }
        compensatedBeatByTrack.set(trackId, beat);
        return beat;
    }

    return { compensationFor, compensatedBeatFor };
}

function createLinkedReleaseCoordinator(): LinkedRestoreCoordinator {
    let linkedRestores: Array<() => void> | undefined;
    function deferLinkedRestore(restore: () => void): void {
        if (!linkedRestores) {
            linkedRestores = [];
        }
        linkedRestores.push(restore);
    }
    function readLinkedValue(trackId: string, deviceId: string, paramId: string) {
        const modulation = readActiveModulationValue(trackId, deviceId, paramId);
        if (modulation !== undefined) {
            return { source: 'modulation' as const, value: modulation };
        }
        const automated = readAppliedAutomationValue(deviceId, paramId);
        if (automated) {
            return { source: 'automation' as const, value: automated.value };
        }
        return undefined;
    }
    function recordLinkedModulation(deviceId: string, paramId: string): void {
        let leaves = reassertedModulationLeaves.get(deviceId);
        if (!leaves) {
            leaves = new Set();
            reassertedModulationLeaves.set(deviceId, leaves);
        }
        leaves.add(paramId);
    }
    function linkedReleaseFor(trackId: string): LinkedAutomationRelease {
        function readValue(deviceId: string, paramId: string) {
            return readLinkedValue(trackId, deviceId, paramId);
        }
        return {
            defer: deferLinkedRestore,
            readValue,
            recordModulation: recordLinkedModulation,
        };
    }
    function flushLinkedRestores(): void {
        if (!linkedRestores) {
            return;
        }
        for (const restore of linkedRestores) {
            restore();
        }
    }
    return { linkedReleaseFor, flushLinkedRestores };
}

function prepareAutomationTracks(clock: AutomationReadClock): readonly Track[] | undefined {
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
        // lane or no lane. The lane loop in runAutomationTickLanes records read
        // beats only for tracks that own a device-family lane, so a lane-less
        // compensated track had no entry and `applyModulationToEngine`
        // evaluated its modulators on that track at the raw playhead — an LFO
        // with no automation beneath it ran D beats ahead of the audio it
        // shapes. `compensatedBeatFor` memoizes per tick, so tracks the lane
        // loop also covers set the same value twice rather than recompute it.
        for (const track of tracks) {
            if (clock.compensationFor(track.id) > 0) {
                deviceReadBeatByTrack.set(track.id, clock.compensatedBeatFor(track.id));
            }
        }
    }
    if (trackSnapshotReplaced) {
        forgetBypassStateOfAbsentDevices();
    }
    return tracks;
}

function recordDeviceReadBeat(trackId: string, beat: number): void {
    deviceReadBeatByTrack.set(trackId, beat);
}

export function beginAutomationTick({
    currentBeat,
    gainAutomationTrackIds,
}: BeginAutomationTickInput): AutomationTick | null {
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
        return null;
    }
    automationState.deliveredLaneSnapshot = autoState.lanes;

    const isDiscontinuity = takeDiscontinuityFlag();

    const now = getCurrentTime();
    const clock = createAutomationClock(currentBeat, now);

    const tracks = prepareAutomationTracks(clock);
    const linked = createLinkedReleaseCoordinator();

    function takeBypassReleaseEdge(deviceId: string, bypassed: boolean): boolean {
        return takeBypassEdge(bypassReleaseEdges, deviceId, bypassed);
    }

    return {
        autoState,
        currentBeat,
        tracks,
        now,
        gainAutomationTrackIds,
        isDiscontinuity,
        trackIndex: automationState.trackIndex,
        compensationFor: clock.compensationFor,
        compensatedBeatFor: clock.compensatedBeatFor,
        recordDeviceReadBeat,
        takeBypassReleaseEdge,
        linkedReleaseFor: linked.linkedReleaseFor,
        flushLinkedRestores: linked.flushLinkedRestores,
    };
}
