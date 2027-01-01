import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { asAudioNode, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { createAudioPreviewIntents } from '../../services/audioPreview/createAudioPreviewIntents';
import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';
import { playAuditionNote } from '../audition';
import { createAudioEngine } from '../engineAccess/createAudioEngine';

import type { BuiltinDeviceNode, TrackChannelStrip } from '../../models/AudioEngineState';

const { state } = vi.hoisted(() => ({ state: { tracks: [] as unknown[] } }));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            get value() {
                return { tracks: state.tracks };
            },
        },
    };
});

const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
const wasm = initSync({ module: new WebAssembly.Module(wasmBytes) });

function isGainNode(node: AudioNode): node is GainNode {
    return 'gain' in node;
}

function isStereoPannerNode(node: AudioNode): node is StereoPannerNode {
    return 'pan' in node;
}

function isAnalyserNode(node: AudioNode): node is AnalyserNode {
    return 'fftSize' in node;
}

function createStrip(toaster: ToasterInstance): TrackChannelStrip {
    const gain = asAudioNode(createMockAudioNode('gain'));
    const pan = asAudioNode(createMockAudioNode('stereo-panner'));
    const analyser = asAudioNode(createMockAudioNode('analyser'));
    if (!isGainNode(gain) || !isStereoPannerNode(pan) || !isAnalyserNode(analyser)) {
        throw new Error('The audio node fixtures do not expose the expected controls.');
    }
    const device: BuiltinDeviceNode = {
        deviceId: 'toaster',
        type: 'toaster',
        parameterIds: [],
        nodes: [gain],
        inputNode: gain,
        outputNode: gain,
        toasterControls: {
            ready: true,
            noteOn: (pad, velocity, pitch = 60) => toaster.note_on(pad, velocity, pitch),
            noteOff: (pad) => toaster.note_off(pad),
            scheduleHit: vi.fn(),
            cancelScheduled: vi.fn(),
            allNotesOff: vi.fn(),
            setFillActive: vi.fn(),
            setParam: vi.fn(),
            setPadParam: vi.fn(),
            setPadDryRouted: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
    return {
        trackId: 'parent',
        preFaderTap: gain,
        gainNode: gain,
        faderNode: gain,
        vcaGainNode: gain,
        postFaderGain: gain,
        panNode: pan,
        panLawGain: gain,
        meterNode: null,
        analyserNode: analyser,
        carrierGate: gain,
        postFaderSendGate: gain,
        preFaderSendGate: gain,
        muted: false,
        nativeCarried: false,
        directOutputMuted: false,
        soloGated: false,
        soloed: false,
        deviceNodes: [device],
        midiFxNodes: [],
        meterBuffer: new Float32Array(128),
    };
}

async function capture(route: 'parent' | 'child' | 'reference', key = 50, deviceState?: unknown): Promise<number[]> {
    const toaster = new ToasterInstance(48_000, 16);
    const intents = createAudioPreviewIntents();
    const engine = createAudioEngine();
    engine.context.close = vi.fn(async () => {});
    const channel = new MessageChannel();
    try {
        // Replay the same kit projection as live loading into the shipped WASM.
        vi.spyOn(channel.port1, 'postMessage').mockImplementation((message: unknown) => {
            if (
                typeof message !== 'object' ||
                message === null ||
                !('type' in message) ||
                !('name' in message) ||
                typeof message.name !== 'string' ||
                !('value' in message) ||
                typeof message.value !== 'number'
            ) {
                throw new Error('Unexpected Toaster kit message.');
            }
            if (message.type === 'param') {
                toaster.set_param(message.name, message.value);
            } else if (message.type === 'padParam' && 'pad' in message && typeof message.pad === 'number') {
                toaster.set_pad_param(message.pad, message.name, message.value);
            } else {
                throw new Error('Unexpected Toaster kit message type.');
            }
        });
        prepareOfflineToaster({ deviceId: 'toaster', deviceState, port: channel.port1 });
        const strip = createStrip(toaster);
        vi.spyOn(engine, 'ensureTrackStrip').mockReturnValue(strip);
        vi.spyOn(engine, 'beginAudioPreviewIntent').mockImplementation(() => intents.beginOrdinary());
        fillAudioEngineToken(engine);
        state.tracks = [
            { id: 'parent', devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }] },
            ...Array.from({ length: 15 }, (_, index) => ({ id: `child-${index}`, parentId: 'parent', devices: [] })),
        ];
        if (route === 'reference') {
            toaster.note_on(14, 100, 60);
        } else {
            playAuditionNote(route === 'parent' ? 'parent' : 'child-14', key, 100);
        }
        const pcm: number[] = [];
        for (let block = 0; block < 16; block++) {
            const base = toaster.process(128);
            pcm.push(...new Float32Array(wasm.memory.buffer, base, 128));
        }
        return pcm;
    } finally {
        intents.dispose();
        channel.port1.close();
        channel.port2.close();
        await engine.dispose();
        toaster.free();
    }
}

it('renders parent audition at the neutral pad pitch while child audition stays pitched', async () => {
    const neutral = await capture('reference');
    const parent = await capture('parent');
    const highAlias = await capture('parent', 74);
    const child = await capture('child');
    expect(neutral.every(Number.isFinite)).toBe(true);
    expect(neutral.some((sample) => sample !== 0)).toBe(true);
    expect(parent).toEqual(neutral);
    expect(highAlias).toEqual(neutral);
    expect(child.every(Number.isFinite)).toBe(true);
    expect(child.some((sample) => sample !== 0)).toBe(true);
    expect(child).not.toEqual(neutral);
});

it('keeps adjacent high pitches distinct when auditioning a tuned FM Kick pad child', async () => {
    const deviceState = {
        version: 1,
        data: {
            kit: {
                percussionShaping: true,
                reverbMix: 0,
                delayMix: 0,
                pads: Array.from({ length: 15 }, (_, index) =>
                    index === 14 ? { engineType: 'fm-kick', tune: 24, tone: 0 } : {}
                ),
            },
        },
    };
    const lower = await capture('child', 78, deviceState);
    const higher = await capture('child', 79, deviceState);

    for (const pcm of [lower, higher]) {
        expect(pcm.every(Number.isFinite)).toBe(true);
        expect(pcm.some((sample) => Math.abs(sample) > 0.1)).toBe(true);
    }
    expect(lower.some((sample, index) => sample !== higher[index])).toBe(true);
});
