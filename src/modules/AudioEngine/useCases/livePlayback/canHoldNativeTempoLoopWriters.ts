import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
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
        (pass.inputs.inheritedStripControls?.length ?? 0) > 0 ||
        (pass.inputs.inheritedSendSoloGates?.length ?? 0) > 0
    );
}

type WriterInputs = NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs'];
type PendingProjection = NonNullable<WriterInputs['pending']>;
type StripValue = WriterInputs['strips'] extends ReadonlyMap<string, infer V> ? V : never;

function hasPendingAutomationTargets(inputs: WriterInputs, pending: PendingProjection): boolean {
    return (
        pending.reference.length > 0 ||
        (pending.loop?.length ?? 0) > 0 ||
        pending.strips.size !== inputs.strips.size ||
        pending.sendLevels.size !== inputs.sendLevels.size ||
        (pending.sendSoloGates?.size ?? 0) !== (inputs.sendSoloGates?.size ?? 0)
    );
}

function stripValuesDiffer(previous: StripValue, value: StripValue): boolean {
    return (
        previous.multiplier !== value.multiplier ||
        previous.gain !== value.gain ||
        previous.muted !== value.muted ||
        previous.soloGated !== value.soloGated ||
        Boolean(previous.directOutputMuted) !== Boolean(value.directOutputMuted)
    );
}

function pendingSendsChanged(inputs: WriterInputs, pending: PendingProjection): boolean {
    for (const [send, level] of pending.sendLevels) {
        if (inputs.sendLevels.get(send) !== level) {
            return true;
        }
    }
    for (const [send, gated] of pending.sendSoloGates ?? []) {
        if ((inputs.sendSoloGates?.get(send) ?? false) !== gated) {
            return true;
        }
    }
    return false;
}

function pendingAutomationChanged(inputs: WriterInputs, pending: PendingProjection): boolean {
    for (const [id, value] of pending.strips) {
        const previous = inputs.strips.get(id);
        if (!previous || stripValuesDiffer(previous, value)) {
            return true;
        }
    }
    return pendingSendsChanged(inputs, pending);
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

function hasNoActiveLoopWork(): boolean {
    return (
        !readRecordingEngaged() &&
        !transportStore.value?.metronomeEnabled &&
        !automationStore.value?.lanes.some((lane) => lane.enabled) &&
        hasNoPendingWriterWork()
    );
}

export function canHoldNativeTempoLoopWriters(tracks: readonly Track[]): boolean {
    const session = nativeLiveGraphSession;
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
        hasNoActiveLoopWork()
    );
}
