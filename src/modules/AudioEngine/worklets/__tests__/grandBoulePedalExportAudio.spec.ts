import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createGrandBouleStore, resetGrandBouleStores } from '#/modules/GrandBoule/stores';
import { captureOfflineGrandBoule, prepareOfflineGrandBoule } from '#/modules/GrandBoule/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { projectChannelBend, projectClipControllerEvents } from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { transportStore } from '#/modules/Transport/stores';

import {
    createOfflineWorkletRenderHarness,
    harnessRmsBetween,
} from '../../../../helpers/__tests__/offlineWorkletRenderHarness';
import { registeredParameterChase } from '../../ports/registeredParameterChase';
import { configureAudioDeviceRuntimeSink } from '../../useCases/configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../useCases/configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../useCases/configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../useCases/configureOfflineYeastMidiProcessing';
import { renderTrackSubgraphOffline } from '../../useCases/offlineRender/renderTrackSubgraphOffline';
import { renderOffline } from '../../useCases/renderOffline';
import { builtinSynthVoice } from '../../useCases/scheduling/builtinSynthVoice';

/**
 * A sustain pedal a clip stores is heard in the export (#7685).
 *
 * The clip strikes one short note under a stored CC64 press and lifts the
 * pedal well after the key comes up. Rendered through the export path into the
 * shipped Grand Boule engine, the note keeps ringing after its note-off; the
 * same clip without the pedal rows is damped there. Every step between the
 * stored row and the engine's damper (the controller projection, the offline
 * scheduler's queue, the processor's `push_sustain`) is real, so a pedal any of
 * them drops renders the damped tail and fails the comparison.
 */

// The voices the render reads, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

const SAMPLE_RATE = 44_100;
const TEMPO = 120;
const SECONDS_PER_BEAT = 60 / TEMPO;
const WASM_PATH = resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm');
const RENDER_TIMEOUT_MS = 60_000;

/** Struck on beat 1, released a quarter beat later. */
const NOTE = { id: 'short', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 };
const NOTE_ON_SECONDS = NOTE.startBeat * SECONDS_PER_BEAT;
const NOTE_OFF_SECONDS = (NOTE.startBeat + NOTE.duration) * SECONDS_PER_BEAT;
/** Pressed before the strike, lifted on beat 3.5, long after the note-off. */
const PEDAL: MidiStoreState['ccByClipId'][string] = [
    { id: 'press', controller: 64, value: 127, beat: 0.5, channel: 0 },
    { id: 'lift', controller: 64, value: 0, beat: 3.5, channel: 0 },
];
/** Half a second after the note-off, still inside the pedal. */
const TAIL_WINDOW = { startSeconds: NOTE_OFF_SECONDS + 0.4, endSeconds: NOTE_OFF_SECONDS + 0.9 };

// The `?worker&url` imports resolve to a bundler URL that vitest cannot serve;
// this spec registers the processor itself by importing its module.
vi.mock('../grandBouleProcessor.ts?worker&url', () => ({ default: 'grand-boule-processor-url' }));
vi.mock('../grandBouleOfflineProcessor.ts?worker&url', () => ({
    default: 'grand-boule-offline-processor-url',
}));
vi.mock('../../useCases/engineAccess/getAudioContext', () => ({
    getAudioContext: () => ({ sampleRate: SAMPLE_RATE }),
}));

const harness = createOfflineWorkletRenderHarness();

function grandBouleTrack(): Track {
    return {
        id: 'gb-track',
        name: 'Piano',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [
            {
                id: 'gb-clip',
                trackId: 'gb-track',
                name: 'Piano Clip',
                startBeat: 0,
                endBeat: 4,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ],
        devices: [{ id: 'gb-device', name: 'Grand Boule', type: 'grand-boule', bypassed: false, parameterValues: {} }],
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

type Render = Readonly<{ strikeRms: number; tailRms: number }>;

async function renderClip(controlChanges: MidiStoreState['ccByClipId'][string]): Promise<Render> {
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: { 'gb-clip': [NOTE] },
        ccByClipId: { 'gb-clip': controlChanges },
        pitchBendByClipId: {},
    });
    const warnings: string[] = [];
    const buffer = await renderTrackSubgraphOffline({
        targetTrackId: 'gb-track',
        renderTracks: [grandBouleTrack()],
        startBeat: 0,
        endBeat: 4,
        onWarning: (message) => warnings.push(message),
    });
    expect(warnings).toEqual([]);
    if (!buffer) {
        throw new Error('The render returned no buffer');
    }
    return {
        strikeRms: harnessRmsBetween({ buffer, startSeconds: NOTE_ON_SECONDS, endSeconds: NOTE_OFF_SECONDS }),
        tailRms: harnessRmsBetween({ buffer, ...TAIL_WINDOW }),
    };
}

beforeAll(async () => {
    harness.installWorkletGlobals({ sampleRate: SAMPLE_RATE });
    await import('../grandBouleOfflineProcessor');
});

beforeEach(() => {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    const wasmBytes = readFileSync(WASM_PATH);
    vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);
    vi.stubGlobal('AudioWorkletNode', harness.AudioWorkletNode);
    vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
            ok: true,
            arrayBuffer: () =>
                Promise.resolve(
                    wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength)
                ),
        })
    );

    configureOfflinePpqEndpointProjection({
        resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
        project: ({ startPpq, endPpq, defaultTempo, sampleRate: rate }) => {
            const startSamples = Math.round((startPpq / defaultTempo) * 60 * rate);
            const endSamples = Math.round((endPpq / defaultTempo) * 60 * rate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds: startSamples / rate,
                endSeconds: endSamples / rate,
                durationSeconds: (endSamples - startSamples) / rate,
            };
        },
    });
    registeredParameterChase.fill(() => []);
    configureOfflineMidiEventProjection({
        createProjector: () => (input) => input.events,
        selectProbability: () => true,
        createChordPitchProjector: () => (input) => input.pitch,
        evaluateAutomationValue: () => 0,
        projectClipControllers: projectClipControllerEvents,
        projectChannelBend,
    });
    configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });

    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    transportStore.set({ ...transportStore.value!, tempo: TEMPO });
});

describe('a stored sustain pedal in the Grand Boule export (#7685)', () => {
    it(
        'keeps a note released under the pedal ringing well past its note-off',
        async () => {
            const damped = await renderClip([]);
            const sustained = await renderClip(PEDAL);

            // Both renders struck the note, so the tails compare a pedal and not a silence.
            expect(damped.strikeRms).toBeGreaterThan(0.01);
            expect(sustained.strikeRms).toBeGreaterThan(0.01);
            expect(damped.tailRms).toBeGreaterThan(0);
            expect(sustained.tailRms).toBeGreaterThan(damped.tailRms * 10);
        },
        RENDER_TIMEOUT_MS
    );
});

describe('session voicing in the ordinary Grand Boule render', () => {
    async function renderVoicing(input: {
        pitch: number;
        name: 'stretchAmount' | 'attackBite';
        value: number;
        direct?: boolean;
        projectOnly?: boolean;
    }): Promise<Float32Array> {
        resetGrandBouleStores();
        const store = createGrandBouleStore('gb-device');
        const state = store.value;
        if (!state) {
            throw new Error('Grand Boule store unavailable');
        }
        store.set({ ...state, config: { ...state.config, [input.name]: input.value } });
        let captures = 0;
        configureAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: (device, source) => {
                captures++;
                let setupSource = source;
                if (input.projectOnly) {
                    setupSource = { projectOnly: true, calibration: null };
                }
                const captured = captureOfflineGrandBoule({
                    deviceId: device.id,
                    deviceState: device.deviceState,
                    ...setupSource,
                });
                return async ({ port }) => {
                    prepareOfflineGrandBoule({ deviceId: device.id, deviceState: device.deviceState, port, captured });
                    if (input.direct) {
                        port.postMessage({ type: 'param', name: input.name, value: input.value });
                    }
                };
            },
        });
        trackStore.set({ tracks: [grandBouleTrack()], selectedTrackId: null, ghostClips: [] });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { 'gb-clip': [{ ...NOTE, pitch: input.pitch, duration: 1 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const warnings: string[] = [];
        const buffer = await renderOffline({
            durationBeats: 4,
            sampleRate: SAMPLE_RATE,
            onWarning: (warning) => warnings.push(warning),
        });
        expect(captures).toBe(1);
        expect(warnings).toEqual([]);
        expect(harnessRmsBetween({ buffer, startSeconds: 0.5, endSeconds: 1 })).toBeGreaterThan(0.0001);
        return buffer.getChannelData(0).slice();
    }

    function differenceRms(a: Float32Array, b: Float32Array, windowSeconds: number, derivative: boolean): number {
        const start = Math.round(NOTE_ON_SECONDS * SAMPLE_RATE);
        const end = start + Math.round(windowSeconds * SAMPLE_RATE);
        let sum = 0;
        for (let frame = start + 1; frame < end; frame++) {
            const difference = (a[frame] ?? 0) - (b[frame] ?? 0);
            const previous = (a[frame - 1] ?? 0) - (b[frame - 1] ?? 0);
            sum += (derivative ? difference - previous : difference) ** 2;
        }
        return Math.sqrt(sum / (end - start - 1));
    }

    it.each([
        { name: 'stretchAmount' as const, pitch: 108, windowSeconds: 0.02, derivative: false },
        { name: 'attackBite' as const, pitch: 60, windowSeconds: 0.006, derivative: true },
    ])(
        '$name reaches a fresh note in the session export',
        async ({ name, pitch, windowSeconds, derivative }) => {
            const zero = await renderVoicing({ name, pitch, value: 0 });
            const repeat = await renderVoicing({ name, pitch, value: 0 });
            const one = await renderVoicing({ name, pitch, value: 1 });
            const directZero = await renderVoicing({ name, pitch, value: 0, direct: true });
            const directOne = await renderVoicing({ name, pitch, value: 1, direct: true });
            expect(differenceRms(zero, repeat, windowSeconds, derivative)).toBe(0);
            expect(differenceRms(directZero, directOne, windowSeconds, derivative)).toBeGreaterThan(0);
            expect(differenceRms(zero, one, windowSeconds, derivative)).toBeGreaterThan(0);
        },
        RENDER_TIMEOUT_MS
    );

    it(
        'does not take session voicing into project-only capture',
        async () => {
            const zero = await renderVoicing({ name: 'stretchAmount', pitch: 108, value: 0, projectOnly: true });
            const one = await renderVoicing({ name: 'stretchAmount', pitch: 108, value: 1, projectOnly: true });
            expect(one).toEqual(zero);
        },
        RENDER_TIMEOUT_MS
    );
});
