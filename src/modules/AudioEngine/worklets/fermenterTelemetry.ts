/**
 * Fermenter telemetry SAB layout and the seqlocked publish performed from
 * `process()`.
 *
 * The layout is duplicated (not imported) on purpose — worklet code stays
 * isolated from app modules, so both sides pin the same literals and the
 * processor specs assert against them. Must match the main-thread Fermenter
 * slot layout.
 */

import { beginTelemetryPublish, endTelemetryPublish } from './telemetrySeqlock';

import type { WorkletFrameClock } from '#/infra/audioWorklet/workletFrameClock';
import type { FermenterInstance } from '../wasm/daw_dsp.js';

export const TELEMETRY_SLOT_FLOATS = 160;
const TELEMETRY_PEAK_L_IDX = 0;
const TELEMETRY_PEAK_R_IDX = 1;
const TELEMETRY_LIFECYCLE_IDX = 2;
const TELEMETRY_ACTIVE_VOICES_IDX = 3;
const TELEMETRY_SCOPE_BASE = 32;
const TELEMETRY_SCOPE_SAMPLES = 128;
export const PROCESS_LIFECYCLE_SLEEP = 3;

/** Publish cadence in frames (~46 ms at 44.1 kHz) — unchanged from the port era. */
const TELEMETRY_PERIOD_FRAMES = 2048;

export type FermenterTelemetryHost = {
    readonly _clock: WorkletFrameClock;
    _telemetryView: Float32Array | null;
    _telemetrySeqView: Int32Array | null;
    _lastPublishedLifecycleState: number | null;
};

function peakMagnitude(view: Float32Array, frames: number): number {
    let peak = 0;
    for (let index = 0; index < frames; index++) {
        const magnitude = Math.abs(view[index] ?? 0);
        if (magnitude > peak) {
            peak = magnitude;
        }
    }
    return peak;
}

function writeTelemetryScope(telemetryView: Float32Array, outL: Float32Array, step: number): void {
    for (let index = 0; index < TELEMETRY_SCOPE_SAMPLES; index++) {
        telemetryView[TELEMETRY_SCOPE_BASE + index] = outL[Math.floor(index * step)] ?? 0;
    }
}

export class FermenterTelemetryPublisher {
    private readonly _host: FermenterTelemetryHost;

    constructor(host: FermenterTelemetryHost) {
        this._host = host;
    }

    publish(
        inst: FermenterInstance,
        outL: Float32Array,
        outR: Float32Array | null,
        lifecycleState: number
    ): void {
        const host = this._host;
        const frames = outL.length;
        const telemetryView = host._telemetryView;
        if (!telemetryView) {
            return;
        }
        const lifecycleChanged = lifecycleState !== host._lastPublishedLifecycleState;
        const periodicPublishDue = host._clock.frame % TELEMETRY_PERIOD_FRAMES < frames;
        if (!lifecycleChanged && !periodicPublishDue) {
            return;
        }
        // Zero means the slot has never been published; store the DSP count plus one.
        const activeVoices = inst.active_voices() + 1;
        if (
            !lifecycleChanged &&
            lifecycleState === PROCESS_LIFECYCLE_SLEEP &&
            telemetryView[TELEMETRY_ACTIVE_VOICES_IDX] === activeVoices
        ) {
            return;
        }
        const peakL = peakMagnitude(outL, frames);
        let peakR = 0;
        if (outR) {
            peakR = peakMagnitude(outR, frames);
        }
        const step = frames / TELEMETRY_SCOPE_SAMPLES;
        beginTelemetryPublish(host._telemetrySeqView);
        telemetryView[TELEMETRY_PEAK_L_IDX] = peakL;
        telemetryView[TELEMETRY_PEAK_R_IDX] = peakR;
        telemetryView[TELEMETRY_LIFECYCLE_IDX] = lifecycleState;
        telemetryView[TELEMETRY_ACTIVE_VOICES_IDX] = activeVoices;
        writeTelemetryScope(telemetryView, outL, step);
        endTelemetryPublish(host._telemetrySeqView);
        host._lastPublishedLifecycleState = lifecycleState;
    }
}
