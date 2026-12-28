import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vitest';

import {
    createDefaultToasterDeviceState,
    getToasterPresets,
    getToasterPresetDeviceState,
    prepareOfflineToaster,
} from '#/modules/Toaster/useCases';

import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';

const wasm = initSync({
    module: new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'))),
});

const RATE = 48_000;
const FRAME_COUNT = 16_384;
const DEFAULT_PAIR = [14, 15];
// Independent expectations for the factory pair trims admitted by the calibration change.
const PAIR_FACTORS: Record<string, number> = {
    'new device': 0.4,
    init: 0.4,
    '808-classic': 0.5,
    '909-punchy': 0.5,
    reggaeton: 0.5,
    'cinematic-perc': 0.5,
    afrobeat: 0.5,
    'latin-bread': 0.5,
    'glitch-bread': 0.5,
};
const OTHER_AUTHORED_SLOTS: Record<string, number[]> = {
    'lofi-crust': [13],
    'minimal-techno': [5],
    'house-classic': [5, 13],
    'ambient-perc': [5, 13],
    reggaeton: [5],
    'world-perc': [11, 12, 13],
    'cinematic-perc': [5],
    'garage-2step': [5],
    afrobeat: [11, 12, 13],
    'glitch-bread': [5],
    'latin-bread': [12, 13],
};

function capturePad(deviceState: unknown, pad: number, velocity: number, dry: boolean) {
    const toaster = new ToasterInstance(RATE, 16);
    const { port1, port2 } = new MessageChannel();
    try {
        vi.spyOn(port1, 'postMessage').mockImplementation((message: unknown) => {
            if (
                typeof message !== 'object' ||
                message === null ||
                !('type' in message) ||
                !('name' in message) ||
                typeof message.name !== 'string' ||
                !('value' in message) ||
                typeof message.value !== 'number'
            ) {
                throw new TypeError('Unexpected Toaster engine message');
            }
            if (message.type === 'param') {
                const value = message.name === 'delay_time' ? message.value / 1000 : message.value;
                const isWetMix = ['reverb_mix', 'delay_mix', 'lofi_mix'].includes(message.name);
                toaster.set_param(message.name, dry && isWetMix ? 0 : value);
            } else if (message.type === 'padParam' && 'pad' in message && typeof message.pad === 'number') {
                toaster.set_pad_param(message.pad, message.name, message.value);
            } else {
                throw new TypeError('Unexpected Toaster engine message type');
            }
        });
        prepareOfflineToaster({ deviceId: 'factory-percussion-pcm', deviceState, port: port1 });
        toaster.note_on(pad, velocity, 60);
        const mono = new Float32Array(FRAME_COUNT);
        let peak = 0;
        for (let offset = 0; offset < FRAME_COUNT; offset += 128) {
            const leftOffset = toaster.process(128);
            const left = new Float32Array(wasm.memory.buffer, leftOffset, 128);
            const right = new Float32Array(wasm.memory.buffer, toaster.get_right_ptr(), 128);
            for (let frame = 0; frame < left.length; frame++) {
                const l = left[frame]!;
                const r = right[frame]!;
                mono[offset + frame] = (l + r) / 2;
                peak = Math.max(peak, Math.abs(l), Math.abs(r));
            }
        }
        expect(toaster.get_nan_flush_count()).toBe(0);
        expect(Number.isFinite(peak)).toBe(true);
        return { mono, peak };
    } finally {
        port1.close();
        port2.close();
        toaster.free();
    }
}

// Unit-energy normalization makes a renamed or gain/pan-scaled copy fail.
function waveformSimilarity(first: Float32Array, second: Float32Array): number {
    let dot = 0;
    let firstEnergy = 0;
    let secondEnergy = 0;
    for (let frame = 0; frame < first.length; frame++) {
        const a = first[frame]!;
        const b = second[frame]!;
        dot += a * b;
        firstEnergy += a * a;
        secondEnergy += b * b;
    }
    return Math.abs(dot) / Math.sqrt(firstEnergy * secondEnergy);
}

const kits = getToasterPresets().map(({ id }) => ({ id, deviceState: getToasterPresetDeviceState(id) }));

it.each([...kits, { id: 'new device', deviceState: createDefaultToasterDeviceState() }])(
    'renders the authored percussion as distinct, bounded hits in $id',
    ({ id, deviceState }) => {
        expect(deviceState).not.toBeNull();
        const dryHits = Array.from({ length: 16 }, (_, pad) => capturePad(deviceState, pad, 100, true).mono);
        const additionalSlots = OTHER_AUTHORED_SLOTS[id] ?? [];
        const authoredSlots = [...DEFAULT_PAIR, ...additionalSlots];
        for (const pad of authoredSlots) {
            const { peak } = capturePad(deviceState, pad, 127, false);
            const factor = DEFAULT_PAIR.includes(pad) ? (PAIR_FACTORS[id] ?? 1) : 1;
            expect(peak, `pad ${pad + 1} peak`).toBeGreaterThan(0.04 * factor);
            expect(peak, `pad ${pad + 1} peak`).toBeLessThan(0.5);
            for (const [neighbor, hit] of dryHits.entries()) {
                if (neighbor === pad) {
                    continue;
                }
                expect(waveformSimilarity(dryHits[pad]!, hit), `pads ${pad + 1} and ${neighbor + 1}`).toBeLessThan(
                    0.95
                );
            }
        }
    }
);

it('keeps the balanced World Grain Rimshot audible at a quiet velocity', () => {
    const state = getToasterPresetDeviceState('world-perc');
    expect(state?.data.kit).toMatchObject({
        voiceCalibration: 'balanced',
        pads: { 13: { name: 'Rimshot', engineType: 'rimshot', midiNote: 49 } },
    });
    const { peak } = capturePad(state, 13, 32, false);
    expect(peak).toBeGreaterThanOrEqual(0.008);
});

it('keeps the original duplicate pair for missing, malformed and partial legacy chunks', () => {
    const missing = capturePad(undefined, 14, 100, false);
    const invalid = { version: 99, data: { kit: {} } };
    const partial = { version: 1, data: { kit: { pads: [{ tune: -5 }] } } };
    expect(missing.peak).toBeGreaterThan(0.04);
    expect(capturePad(undefined, 15, 100, false)).toEqual(missing);
    for (const chunk of [invalid, partial]) {
        expect(capturePad(chunk, 14, 100, false)).toEqual(missing);
        expect(capturePad(chunk, 15, 100, false)).toEqual(missing);
    }
    expect(
        waveformSimilarity(missing.mono, capturePad(createDefaultToasterDeviceState(), 14, 100, false).mono)
    ).toBeLessThan(0.95);
});
