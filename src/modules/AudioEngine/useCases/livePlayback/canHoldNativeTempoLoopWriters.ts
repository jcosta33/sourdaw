import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { punchRecordingStore } from '#/modules/PunchRecording/stores';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';

import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { isOfflineInstrumentDevice } from '../offlineRender/isOfflineInstrumentDevice';

import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { pendingLiveHoldMasks } from './pendingLiveHoldReleaseState';
import { receivesLiveInput } from './receivesLiveInput';
import { stripIdsHoldingLiveClips } from './stripIdsHoldingLiveClips';

function hasPendingAutomationWork(): boolean {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass) {
        return false;
    }
    if (hasAutomationTargets(pass)) {
        return true;
    }
    const pending = pass.inputs.pending;
    if (!pending) {
        return false;
    }
    if (hasPendingAutomationTargets(pass.inputs, pending)) {
        return true;
    }
    return pendingAutomationChanged(pass.inputs, pending);
}

function hasAutomationTargets(pass: NonNullable<typeof nativeLiveAutomationWriter.pass>): boolean {
    return (
        pass.targets.length > 0 ||
        (pass.loopTargets?.length ?? 0) > 0 ||
        pass.inputs.inheritedHolds.length > 0 ||
        (pass.inputs.inheritedStripControls?.length ?? 0) > 0
    );
}

function hasPendingAutomationTargets(
    inputs: NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs'],
    pending: NonNullable<NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs']['pending']>
): boolean {
    return (
        pending.reference.length > 0 ||
        (pending.loop?.length ?? 0) > 0 ||
        pending.strips.size !== inputs.strips.size ||
        pending.sendLevels.size !== inputs.sendLevels.size
    );
}

function pendingAutomationChanged(
    inputs: NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs'],
    pending: NonNullable<NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs']['pending']>
): boolean {
    for (const [id, value] of pending.strips) {
        const previous = inputs.strips.get(id);
        if (
            !previous ||
            previous.multiplier !== value.multiplier ||
            previous.gain !== value.gain ||
            previous.muted !== value.muted ||
            previous.soloGated !== value.soloGated
        ) {
            return true;
        }
    }
    for (const [send, level] of pending.sendLevels) {
        if (inputs.sendLevels.get(send) !== level) {
            return true;
        }
    }
    return false;
}

function hasNativeAudioCarrier(tracks: readonly Track[]): boolean {
    const session = nativeLiveGraphSession;
    return (
        session.rolling &&
        session.startsPending === 0 &&
        transportStore.value?.isPlaying === true &&
        session.audibleCarrier &&
        stripIdsHoldingLiveClips(tracks.filter((track) => !session.carriedStripIds.has(track.id))).size === 0 &&
        session.inputMonitorTrackIds.length === 0
    );
}

function hasNoPendingWriterWork(): boolean {
    return (
        !hasPendingAutomationWork() &&
        pendingLiveHoldMasks.every((mask) => mask === 0) &&
        nativeLiveMidiWriter.owedClears.size === 0 &&
        (nativeLiveMidiWriter.pass?.targets.length ?? 0) === 0
    );
}

function hasNoActiveLoopWork(station: typeof loopStationStore.value, activeStation: boolean | undefined): boolean {
    return (
        !readRecordingEngaged() &&
        !punchRecordingStore.value?.enabled &&
        !transportStore.value?.metronomeEnabled &&
        !(station?.armed && station.syncToTransport) &&
        !activeStation &&
        !automationStore.value?.lanes.some((lane) => lane.enabled) &&
        hasNoPendingWriterWork()
    );
}

export function canHoldNativeTempoLoopWriters(tracks: readonly Track[]): boolean {
    const session = nativeLiveGraphSession;
    const station = loopStationStore.value;
    const activeStation = station?.slots.some((slot) =>
        ['waiting', 'queuedRecord', 'recording', 'queuedFinish', 'finishing', 'playing', 'overdubbing'].includes(
            slot.state
        )
    );
    const hasComp = takeLaneStore.value?.lanes.some(
        (lane) =>
            session.clipProgrammeSource?.scheduledStripIds.has(lane.trackId) &&
            (lane.activeCompRegions.length > 0 || (lane.baseGapAudioSources?.length ?? 0) > 0)
    );
    const noteSource = tracks.some((track) =>
        track.devices.some(
            (device) =>
                isOfflineInstrumentDevice(device.type) ||
                isMidiTransformDevice(device.type) ||
                (track.kind === 'midi' && device.externalInstanceId !== undefined)
        )
    );
    return (
        hasNativeAudioCarrier(tracks) &&
        !tracks.some(receivesLiveInput) &&
        !noteSource &&
        !hasComp &&
        hasNoActiveLoopWork(station, activeStation)
    );
}
