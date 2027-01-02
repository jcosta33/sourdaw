import { nextWorkletFrame, type WorkletFrameClock } from '#/infra/audioWorklet/workletFrameClock';

import { applyGrinderParam, isGrinderLiveParameter } from '../models/GrinderRuntimeControl';
import { createLatencyReport } from '../models/OfflineLatencyReport';
import { SET_FALLBACK_PARAM_COMMAND } from '../models/RuntimeDeviceControl';
import {
    APPLY_GRINDER_PRESET_COMMAND,
    GRINDER_PRESET_RESULT,
    type RuntimeGrinderPreset,
} from '../models/RuntimeGrinderPreset';
import { type GrinderInstance } from '../wasm/daw_dsp.js';

import { type EffectRestGate, type GrinderRestTracker } from './effectRestGate';
import {
    APPLY_GRINDER_NEURAL_PATCH_COMMAND,
    COMPLETE_OFFLINE_GRINDER_SETUP_COMMAND,
    isCompleteOfflineSetupMessage,
    isPresetEnvelope,
    parseFallbackControlInitialization,
    parseFallbackControlMessage,
    parseNeuralPatchMessage,
    type FallbackControlTarget,
    type ParsedFallbackControl,
    type ParsedNeuralPatch,
    type ScheduledFallbackControl,
    type ScheduledFallbackScheduling,
    type UnknownRecord,
} from './grinderControlMessages';
import { type GrinderPresetAutomation } from './grinderPresetAutomation';
import {
    applyGrinderPreset,
    applyNeuralPatch,
    isPresetData,
    type LoadedNeuralModelDigest,
    type PresetAddress,
} from './grinderPresetControl';

export type GrinderRuntimeControlHost = {
    readonly port: MessagePort;
    _instance: GrinderInstance | null;
    _faulted: boolean;
    _ready: boolean;
    _fallbackControlGeneration: number | null;
    _fallbackControlTarget: FallbackControlTarget | null;
    _lastFallbackControlSequence: number;
    _hasFallbackControlSequenceGap: boolean;
    _pendingFallbackControls: Array<ScheduledFallbackControl | null>;
    readonly _clock: WorkletFrameClock;
    readonly _loadedNeuralModelDigest: LoadedNeuralModelDigest;
    readonly presetAutomation: GrinderPresetAutomation;
    readonly _restGate: EffectRestGate;
    readonly _restTracker: GrinderRestTracker;
    _refreshWasmViewsIfMemoryChanged(): void;
    _postLatencyChanged(latency: number): void;
    _applyFallbackControl(parameterId: string, value: number, reportLatency: boolean): void;
};

export function initializeFallbackControl(host: GrinderRuntimeControlHost, message: UnknownRecord): boolean {
    if (host._fallbackControlGeneration !== null) {
        return false;
    }
    const initialization = parseFallbackControlInitialization(message);
    if (!initialization) {
        return false;
    }
    host._fallbackControlTarget = initialization.target;
    host._fallbackControlGeneration = initialization.workletGeneration;
    host._lastFallbackControlSequence = 0;
    host._hasFallbackControlSequenceGap = false;
    host._pendingFallbackControls.fill(null);
    return true;
}

function hasPendingFallbackControls(pending: readonly (ScheduledFallbackControl | null)[]): boolean {
    for (const control of pending) {
        if (control !== null) {
            return true;
        }
    }
    return false;
}

function isOfflineSetupStateReady(host: GrinderRuntimeControlHost, nextFrame: number): boolean {
    return (
        host._ready &&
        !host._faulted &&
        host._instance !== null &&
        nextFrame === 0 &&
        !host._hasFallbackControlSequenceGap &&
        !hasPendingFallbackControls(host._pendingFallbackControls)
    );
}

export function completeOfflineGrinderSetup(host: GrinderRuntimeControlHost, message: UnknownRecord): boolean {
    if (message.command !== COMPLETE_OFFLINE_GRINDER_SETUP_COMMAND) {
        return false;
    }
    const target = host._fallbackControlTarget;
    const nextFrame = nextWorkletFrame(host._clock, currentFrame);
    if (
        !isOfflineSetupStateReady(host, nextFrame) ||
        target === null ||
        !isCompleteOfflineSetupMessage(
            message,
            target,
            host._fallbackControlGeneration,
            host._lastFallbackControlSequence
        )
    ) {
        throw new Error('Grinder offline setup was not completely consumed before rendering');
    }
    host.port.postMessage({
        type: 'ready',
        phase: 'offline-grinder-setup',
        schemaVersion: 1,
        sampleFrame: nextFrame,
        target: { trackId: target.trackId, deviceId: target.deviceId, deviceType: target.deviceType },
        correlation: {
            workletGeneration: host._fallbackControlGeneration,
            controlSequence: host._lastFallbackControlSequence,
        },
    });
    return true;
}

function isFallbackControlBound(
    host: GrinderRuntimeControlHost,
    bound: FallbackControlTarget,
    control: ParsedFallbackControl
): boolean {
    return (
        control.workletGeneration === host._fallbackControlGeneration &&
        control.controlSequence > host._lastFallbackControlSequence &&
        control.target.trackId === bound.trackId &&
        control.target.deviceId === bound.deviceId &&
        control.target.deviceType === bound.deviceType
    );
}

function isFallbackControlParameterAllowed(control: ParsedFallbackControl, bound: FallbackControlTarget): boolean {
    const parameterId = control.target.parameterId;
    return (
        bound.parameterIds.includes(parameterId) ||
        (control.scheduling.kind === 'immediate' &&
            bound.allowUncapturedImmediate &&
            isGrinderLiveParameter(parameterId))
    );
}

function recordFallbackControlSequence(host: GrinderRuntimeControlHost, controlSequence: number): void {
    if (controlSequence !== host._lastFallbackControlSequence + 1) {
        host._hasFallbackControlSequenceGap = true;
    }
    host._lastFallbackControlSequence = controlSequence;
}

function findEmptyPendingControlSlot(pending: readonly (ScheduledFallbackControl | null)[]): number {
    for (let index = 0; index < pending.length; index++) {
        if (pending[index] === null) {
            return index;
        }
    }
    return -1;
}

function applyScheduledFallbackControl(
    host: GrinderRuntimeControlHost,
    control: ParsedFallbackControl,
    scheduling: ScheduledFallbackScheduling,
    nextFrame: number
): boolean {
    if (nextFrame > scheduling.deadlineFrame) {
        return true;
    }
    if (nextFrame < scheduling.targetFrame) {
        const slot = findEmptyPendingControlSlot(host._pendingFallbackControls);
        if (slot === -1) {
            return true;
        }
        host._pendingFallbackControls[slot] = {
            parameterId: control.target.parameterId,
            value: control.value,
            targetFrame: scheduling.targetFrame,
            deadlineFrame: scheduling.deadlineFrame,
        };
        return true;
    }
    return false;
}

export function handleFallbackControl(host: GrinderRuntimeControlHost, message: UnknownRecord): boolean {
    if (message.command !== SET_FALLBACK_PARAM_COMMAND) {
        return false;
    }
    const control = parseFallbackControlMessage(message);
    if (!control) {
        return true;
    }
    const bound = host._fallbackControlTarget;
    if (bound === null || host._fallbackControlGeneration === null) {
        return true;
    }
    if (!isFallbackControlBound(host, bound, control)) {
        return true;
    }
    if (!isFallbackControlParameterAllowed(control, bound)) {
        return true;
    }
    recordFallbackControlSequence(host, control.controlSequence);
    const nextFrame = nextWorkletFrame(host._clock, currentFrame);
    const scheduling = control.scheduling;
    if (scheduling.kind === 'scheduled') {
        if (applyScheduledFallbackControl(host, control, scheduling, nextFrame)) {
            return true;
        }
    }
    host._applyFallbackControl(control.target.parameterId, control.value, true);
    return true;
}

function isNeuralPatchAuthorized(
    host: GrinderRuntimeControlHost,
    bound: FallbackControlTarget,
    control: ParsedNeuralPatch
): boolean {
    return (
        host._fallbackControlGeneration !== null &&
        control.workletGeneration === host._fallbackControlGeneration &&
        control.controlSequence > host._lastFallbackControlSequence &&
        control.target.trackId === bound.trackId &&
        control.target.deviceId === bound.deviceId &&
        control.target.deviceType === bound.deviceType
    );
}

export function handleNeuralPatch(host: GrinderRuntimeControlHost, message: UnknownRecord): boolean {
    if (message.command !== APPLY_GRINDER_NEURAL_PATCH_COMMAND) {
        return false;
    }
    const control = parseNeuralPatchMessage(message);
    if (!control) {
        return true;
    }
    const bound = host._fallbackControlTarget;
    const instance = host._instance;
    if (bound === null || instance === null || host._faulted) {
        return true;
    }
    if (!isNeuralPatchAuthorized(host, bound, control)) {
        return true;
    }
    recordFallbackControlSequence(host, control.controlSequence);
    const oldLatency = instance.get_latency_samples();
    applyNeuralPatch(instance, control.patch, host._loadedNeuralModelDigest);
    host._restGate.wake();
    const newLatency = instance.get_latency_samples();
    host._refreshWasmViewsIfMemoryChanged();
    if (newLatency !== oldLatency) {
        host._postLatencyChanged(newLatency);
    }
    return true;
}

function resetNeuralModelDigest(host: GrinderRuntimeControlHost, parameterId: string, value: number): void {
    if (parameterId === 'neuralModelSlot' || (parameterId === 'neuralModelMode' && value <= 0.5)) {
        host._loadedNeuralModelDigest.current = null;
    }
}

export function applyFallbackControl(
    host: GrinderRuntimeControlHost,
    parameterId: string,
    value: number,
    reportLatency: boolean
): void {
    const instance = host._instance;
    if (instance === null || host._faulted) {
        return;
    }
    host._restGate.wake();
    host._restTracker.updateParam(parameterId, value);
    if (host.presetAutomation.setManualTarget(parameterId, value)) {
        return;
    }
    const oldLatency = instance.get_latency_samples();
    applyGrinderParam(instance, parameterId, value);
    resetNeuralModelDigest(host, parameterId, value);
    const newLatency = instance.get_latency_samples();
    if (reportLatency && newLatency !== oldLatency) {
        host._postLatencyChanged(newLatency);
    }
}

export function reportLatency(host: GrinderRuntimeControlHost): void {
    const instance = host._instance;
    if (instance === null || host._faulted) {
        host.port.postMessage(createLatencyReport(null));
        return;
    }
    host.port.postMessage(createLatencyReport(instance.get_latency_samples()));
}

export function applyDueFallbackControls(host: GrinderRuntimeControlHost): void {
    const pendingControls = host._pendingFallbackControls;
    const frame = host._clock.frame;
    for (let index = 0; index < pendingControls.length; index++) {
        const pending = pendingControls[index];
        if (!pending) {
            continue;
        }
        if (frame > pending.deadlineFrame) {
            pendingControls[index] = null;
            continue;
        }
        if (frame >= pending.targetFrame) {
            pendingControls[index] = null;
            host._applyFallbackControl(pending.parameterId, pending.value, false);
        }
    }
}

function ownsPresetAddress(host: GrinderRuntimeControlHost, address: PresetAddress): boolean {
    const bound = host._fallbackControlTarget;
    return (
        bound !== null &&
        bound.allowUncapturedImmediate &&
        address.target.trackId === bound.trackId &&
        address.target.deviceId === bound.deviceId &&
        address.target.deviceType === bound.deviceType &&
        address.correlation.workletGeneration === host._fallbackControlGeneration &&
        address.correlation.controlSequence === host._lastFallbackControlSequence + 1
    );
}

function replyToPreset(host: GrinderRuntimeControlHost, address: PresetAddress, result: number | string): void {
    const base = { type: GRINDER_PRESET_RESULT, schemaVersion: 1, ...address };
    if (typeof result === 'number') {
        host.port.postMessage({ ...base, status: 'installed', latency: result });
        return;
    }
    host.port.postMessage({ ...base, status: 'refused', reason: result });
}

export function handlePreset(host: GrinderRuntimeControlHost, message: UnknownRecord): void {
    if (message.command !== APPLY_GRINDER_PRESET_COMMAND) {
        return;
    }
    if (!isPresetEnvelope(message)) {
        return;
    }
    const address: PresetAddress = { target: message.target, correlation: message.correlation };
    if (!ownsPresetAddress(host, address)) {
        return;
    }
    host._lastFallbackControlSequence = address.correlation.controlSequence;
    const instance = host._instance;
    if (instance === null || host._faulted || !host._ready) {
        replyToPreset(host, address, 'Grinder preset target is unavailable');
        return;
    }
    if (!isPresetData(message)) {
        replyToPreset(host, address, 'Grinder preset payload is invalid');
        return;
    }
    const rejection = applyGrinderPreset({
        instance,
        preset: message,
        loadedModelDigest: host._loadedNeuralModelDigest,
        automation: host.presetAutomation,
    });
    if (rejection === null) {
        syncRestTrackerForPreset(host, message);
    }
    host._refreshWasmViewsIfMemoryChanged();
    replyToPreset(host, address, rejection ?? instance.get_latency_samples());
}

function syncRestTrackerForPreset(host: GrinderRuntimeControlHost, preset: RuntimeGrinderPreset): void {
    host._restGate.wake();
    for (const entry of preset.parameters) {
        host._restTracker.updateParam(entry.parameterId, entry.value);
    }
    for (const id of preset.resetParameterIds) {
        host._restTracker.restoreParam(id);
    }
    for (const entry of preset.overrides) {
        host._restTracker.updateParam(entry.parameterId, entry.value);
    }
}
