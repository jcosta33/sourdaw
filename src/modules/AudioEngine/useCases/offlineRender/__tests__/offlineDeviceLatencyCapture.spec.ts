/**
 * An offline render compensates with the latency its own device instance has
 * for the captured parameters at the render's rate, never with whatever the
 * live device last reported (#7639).
 *
 * The live report is stale while the device loads or before its queued
 * parameters land: a Grinder switched to neural capture read 0, then 20 (its
 * default), then its real figure across one session, so consecutive exports
 * compensated differently and stopped matching.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';

import { shippedWasmModule } from '../../../testing/shippedWasmModules';
import { initSync, GrinderInstance } from '../../../wasm/daw_dsp.js';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { externalLatencyRegistry } from '../../latencyCompensation/compensation/externalLatencyRegistry';
import { getCompensationDelay } from '../../latencyCompensation/compensation/getCompensationDelay';
import { type LatencyCompensationInput } from '../../latencyCompensation/compensation/LatencyCompensationInput';
import { captureOfflineRenderRuntimeInput } from '../captureOfflineRenderRuntimeInput';
import { resolveOfflineDeviceLatency } from '../resolveOfflineDeviceLatency';

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    fetchCompiledWasmModule: (url: string) => Promise.resolve(shippedWasmModule(url)),
}));

/** Grinder's Lead channel: three preamp stages, 26 frames at any rate, where its default delays 20. */
const LEAD_CHANNEL = { channel: 2, gain: 7 } as const;

function track(id: string, devices: Track['devices']): Track {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices,
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function grinderTrack(id: string, deviceId: string, parameterValues: Record<string, number>): Track {
    return track(id, [{ id: deviceId, name: 'Grinder', type: 'grinder', bypassed: false, parameterValues }]);
}

/** What a fresh Grinder engine delays by for these parameters, read straight from the shipped binary. */
function engineLatencyMs(parameterValues: Record<string, number>, sampleRate: number): number {
    initSync({ module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm') });
    const engine = new GrinderInstance(sampleRate);
    try {
        for (const [name, value] of Object.entries(parameterValues)) {
            engine.set_param(name, value);
        }
        return (engine.get_latency_samples() / sampleRate) * 1000;
    } finally {
        engine.free();
    }
}

/** A render's capture, then the resolution every render awaits before it reads a figure. */
function captureLatency(tracks: readonly Track[], sampleRate: number): Promise<LatencyCompensationInput> {
    const runtime = captureOfflineRenderRuntimeInput(tracks);
    return resolveOfflineDeviceLatency({ tracks, routes: [], deviceLatencyMs: runtime.deviceLatencyMs }, sampleRate);
}

describe('offline capture takes device latency from the captured parameters (#7639)', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        externalLatencyRegistry.clear();
    });

    it('measures the Lead channel at a figure distinct from the default, at both rates', () => {
        expect([engineLatencyMs(LEAD_CHANNEL, 44_100), engineLatencyMs(LEAD_CHANNEL, 96_000)]).toEqual([
            (26 / 44_100) * 1000,
            (26 / 96_000) * 1000,
        ]);
        expect(engineLatencyMs({}, 48_000)).toBe((20 / 48_000) * 1000);
    });

    it.each([0, (20 / 48_000) * 1000, (7 / 48_000) * 1000])(
        'ignores a live report of %f ms and uses the engine figure at the render rate',
        async (staleMs) => {
            externalLatencyRegistry.set('grinder-1', staleMs);
            const { deviceLatencyMs } = await captureLatency(
                [grinderTrack('guitar', 'grinder-1', LEAD_CHANNEL)],
                96_000
            );
            expect(deviceLatencyMs.get('grinder-1')).toBe(engineLatencyMs(LEAD_CHANNEL, 96_000));
        }
    );

    it('resolves the same figures whatever the live device reports between and during renders', async () => {
        // A record of its own, so the edit below lands on the saved parameters only.
        const lead: Record<string, number> = { channel: LEAD_CHANNEL.channel, gain: LEAD_CHANNEL.gain };
        const tracks = [grinderTrack('guitar', 'grinder-1', {}), grinderTrack('drums', 'grinder-2', lead)];
        externalLatencyRegistry.set('grinder-2', 0);
        const first = await captureLatency(tracks, 48_000);

        externalLatencyRegistry.set('grinder-2', (20 / 48_000) * 1000);
        const during = captureLatency(tracks, 48_000);
        // Neither a report nor an edit landing while the engines load reaches the figure.
        externalLatencyRegistry.set('grinder-2', (7 / 48_000) * 1000);
        lead.channel = 0;
        const second = await during;

        expect([...second.deviceLatencyMs]).toEqual([...first.deviceLatencyMs]);
        expect(Object.fromEntries(first.deviceLatencyMs)).toEqual({
            'grinder-1': engineLatencyMs({}, 48_000),
            'grinder-2': engineLatencyMs(LEAD_CHANNEL, 48_000),
        });
    });

    it('lines a dry track up with the Grinder track by the device real latency, not its stale report', async () => {
        externalLatencyRegistry.set('grinder-1', 0);
        const latency = await captureLatency(
            [grinderTrack('guitar', 'grinder-1', LEAD_CHANNEL), track('drums', [])],
            48_000
        );
        expect({
            guitar: getCompensationDelay('guitar', undefined, undefined, latency),
            drums: getCompensationDelay('drums', undefined, undefined, latency),
        }).toEqual({ guitar: 0, drums: engineLatencyMs(LEAD_CHANNEL, 48_000) / 1000 });
    });

    it('refuses to read a latent device the render has not resolved', () => {
        const tracks = [grinderTrack('guitar', 'grinder-1', LEAD_CHANNEL), track('drums', [])];
        externalLatencyRegistry.set('grinder-1', 0);
        const unresolved = {
            tracks,
            routes: [],
            deviceLatencyMs: captureOfflineRenderRuntimeInput(tracks).deviceLatencyMs,
        };
        expect(() => getCompensationDelay('drums', undefined, undefined, unresolved)).toThrow(
            'Offline render read the latency of device "grinder-1" (grinder) before resolving it'
        );
    });
});
