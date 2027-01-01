/**
 * The publish that carries a native Fermenter's meter and voice count from the
 * transport poll into the panel's telemetry store.
 *
 * The poll's map is keyed for every fermenter device the engine holds, carried
 * or not, so this publisher narrows it to the devices on the audible carried
 * strips and always hands the sink a complete replacement map. An empty map is
 * the clear: a stopped engine, an ownership loss or a device that left the
 * graph must not leave the meter lit or a stale voice count on the panel.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import {
    stoppedEngineTransportPosition,
    type EngineTransportPosition,
    type NativeFermenterReading,
} from '../../../models/EngineTransportPosition';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { publishNativeFermenterTelemetry } from '../publishNativeFermenterTelemetry';

const updateNativeFermenterTelemetry = vi.fn();

function fermenterReading(overrides: Partial<NativeFermenterReading> = {}): NativeFermenterReading {
    return {
        activeVoices: 3,
        peakL: 0.5,
        peakR: 0.25,
        scope: Array.from({ length: 128 }, (_, index) => index / 128),
        ...overrides,
    };
}

function readingCarrying(
    fermenterTelemetry: Record<string, NativeFermenterReading>,
    overrides: Partial<EngineTransportPosition> = {}
): EngineTransportPosition {
    return { ...stoppedEngineTransportPosition, running: true, fermenterTelemetry, ...overrides };
}

function sessionHolds(input: {
    audible: boolean;
    carried: readonly string[];
    chains: Record<string, readonly string[]>;
}): void {
    nativeLiveGraphSession.audibleCarrier = input.audible;
    nativeLiveGraphSession.carriedStripIds = new Set(input.carried);
    nativeLiveGraphSession.nativeChainByStripId = new Map(Object.entries(input.chains));
}

describe('publishNativeFermenterTelemetry', () => {
    beforeEach(() => {
        updateNativeFermenterTelemetry.mockReset();
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), updateNativeFermenterTelemetry });
        sessionHolds({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-fermenter'] } });
    });

    afterEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        sessionHolds({ audible: false, carried: [], chains: {} });
    });

    it('projects the owned device reading into a fresh scope buffer', () => {
        const reading = fermenterReading();

        publishNativeFermenterTelemetry(readingCarrying({ 'd-fermenter': reading }));

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledTimes(1);
        const [readings] = updateNativeFermenterTelemetry.mock.calls[0] as [Record<string, unknown>];
        expect(Object.keys(readings)).toEqual(['d-fermenter']);
        const projected = readings['d-fermenter'] as {
            peakL: number;
            peakR: number;
            scopeBuffer: Float32Array;
            activeVoices: number;
        };
        expect(projected.peakL).toBe(0.5);
        expect(projected.peakR).toBe(0.25);
        expect(projected.activeVoices).toBe(3);
        expect(projected.scopeBuffer).toBeInstanceOf(Float32Array);
        expect(projected.scopeBuffer).toHaveLength(128);
        expect(Array.from(projected.scopeBuffer)).toEqual(reading.scope);
    });

    it('passes an empty replacement map when the engine is not running', () => {
        publishNativeFermenterTelemetry(
            readingCarrying({ 'd-fermenter': fermenterReading() }, { running: false, playing: false })
        );

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledExactlyOnceWith({});
    });

    it('clears when the session stops owning the device', () => {
        sessionHolds({ audible: false, carried: ['track-1'], chains: { 'track-1': ['d-fermenter'] } });

        publishNativeFermenterTelemetry(readingCarrying({ 'd-fermenter': fermenterReading() }));

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledExactlyOnceWith({});
    });

    it('clears when the device is no longer in a carried chain', () => {
        sessionHolds({ audible: true, carried: ['track-1'], chains: { 'track-1': ['d-eq'] } });

        publishNativeFermenterTelemetry(readingCarrying({ 'd-fermenter': fermenterReading() }));

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledExactlyOnceWith({});
    });

    it('filters devices no audible carried chain owns out of the map', () => {
        publishNativeFermenterTelemetry(
            readingCarrying({
                'd-fermenter': fermenterReading(),
                'd-elsewhere': fermenterReading({ peakL: 0.9 }),
            })
        );

        const [readings] = updateNativeFermenterTelemetry.mock.calls[0] as [Record<string, unknown>];
        expect(Object.keys(readings)).toEqual(['d-fermenter']);
    });

    it('publishes a parked engine reading rather than gating telemetry on playing', () => {
        publishNativeFermenterTelemetry(
            readingCarrying(
                { 'd-fermenter': fermenterReading({ activeVoices: 0, peakL: 0, peakR: 0 }) },
                { playing: false }
            )
        );

        const [readings] = updateNativeFermenterTelemetry.mock.calls[0] as [Record<string, unknown>];
        expect(Object.keys(readings)).toEqual(['d-fermenter']);
        expect((readings['d-fermenter'] as { activeVoices: number }).activeVoices).toBe(0);
    });

    it('publishes an empty map for a payload without the Fermenter telemetry field', () => {
        publishNativeFermenterTelemetry({ ...stoppedEngineTransportPosition, running: true });

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledExactlyOnceWith({});
    });
});
