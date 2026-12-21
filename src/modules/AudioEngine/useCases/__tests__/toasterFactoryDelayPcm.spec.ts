import { readFileSync } from 'node:fs';

import { expect, it, vi } from 'vitest';

import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';

const sampleRate = 48_000;
const quantum = 128;
const frames = sampleRate * 3;
const wasm = initSync({ module: new WebAssembly.Module(readFileSync('public/wasm/daw-dsp/daw_dsp_bg.wasm')) });
const singleTapKits = [
    { id: 'minimal-techno', name: 'Minimal Rye', pad: 5, delayMs: 187.5 },
    { id: 'house-classic', name: 'House Bread', pad: 5, delayMs: 250 },
    { id: 'garage-2step', name: 'Garage Crouton', pad: 5, delayMs: 125 },
];
const cinematicKit = { id: 'cinematic-perc', name: 'Cinematic Crumb', pad: 2, delayMs: 625 };
const kits = [...singleTapKits, cinematicKit];

type RenderControl = 'factory' | 'send off' | 'return off' | 'feedback off';

function render(deviceState: unknown, pad: number, control: RenderControl = 'factory') {
    const toaster = new ToasterInstance(sampleRate, 16);
    const channel = new MessageChannel();
    const stereo = [new Float32Array(frames), new Float32Array(frames)] as const;
    try {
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
                throw new Error('Unexpected Toaster kit message');
            }
            if (message.type === 'param') {
                // The production worklet converts this kit parameter from milliseconds to seconds.
                toaster.set_param(message.name, message.name === 'delay_time' ? message.value / 1000 : message.value);
            } else if (message.type === 'padParam' && 'pad' in message && typeof message.pad === 'number') {
                toaster.set_pad_param(message.pad, message.name, message.value);
            } else {
                throw new Error('Unexpected Toaster kit message type');
            }
        });
        prepareOfflineToaster({ deviceId: 'factory-delay-test', deviceState, port: channel.port1 });
        if (control === 'send off') {
            toaster.set_pad_param(pad, 'send_delay', 0);
        }
        if (control === 'return off') {
            toaster.set_param('delay_mix', 0);
        }
        if (control === 'feedback off') {
            toaster.set_param('delay_feedback', 0);
        }
        toaster.note_on(pad, 100, 60);
        for (let frame = 0; frame < frames; frame += quantum) {
            const left = toaster.process(quantum);
            stereo[0].set(new Float32Array(wasm.memory.buffer, left, quantum), frame);
            stereo[1].set(new Float32Array(wasm.memory.buffer, toaster.get_right_ptr(), quantum), frame);
        }
        expect(toaster.get_nan_flush_count()).toBe(0);
        return stereo;
    } finally {
        channel.port1.close();
        channel.port2.close();
        toaster.free();
    }
}

function peak(pcm: Float32Array, start = 0, end = pcm.length): number {
    let result = 0;
    for (let frame = start; frame < end; frame++) {
        result = Math.max(result, Math.abs(pcm[frame]!));
    }
    return result;
}

it.each(kits)('renders the $name factory echo at $delayMs ms', ({ id, pad, delayMs }) => {
    const saved = getToasterPresetDeviceState(id);
    expect(saved).not.toBeNull();
    const wet = render(saved, pad);
    const dry = render(saved, pad, 'send off');
    const muted = render(saved, pad, 'return off');
    const delayFrame = Math.round((delayMs / 1000) * sampleRate);

    for (const side of [0, 1] as const) {
        expect(wet[side].every(Number.isFinite)).toBe(true);
        expect(peak(wet[side])).toBeLessThan(0.5);
        expect(peak(dry[side], 0, delayFrame)).toBeGreaterThan(0.001);
        expect(peak(muted[side].map((sample, frame) => sample - dry[side][frame]!))).toBe(0);

        const echo = wet[side].map((sample, frame) => sample - dry[side][frame]!);
        const firstEcho = peak(echo, delayFrame - 1, delayFrame + 2048);
        const firstFrame = echo.findIndex((sample) => Math.abs(sample) > firstEcho * 0.001);
        expect(firstEcho / peak(dry[side], 0, delayFrame)).toBeGreaterThan(0.06);
        expect(firstEcho / peak(dry[side], 0, delayFrame)).toBeLessThan(0.17);
        expect(peak(echo, 0, delayFrame - 1)).toBe(0);
        expect(firstFrame).toBeGreaterThanOrEqual(delayFrame - 1);
        expect(firstFrame).toBeLessThan(delayFrame + 64);
    }
});

it.each(singleTapKits)('renders the $name echo without feedback repeats', ({ id, pad }) => {
    const saved = getToasterPresetDeviceState(id);
    expect(saved).not.toBeNull();
    const wet = render(saved, pad);
    const once = render(saved, pad, 'feedback off');

    for (const side of [0, 1] as const) {
        const feedback = wet[side].map((sample, frame) => sample - once[side][frame]!);
        expect(peak(feedback)).toBe(0);
    }
});

it('renders decaying feedback repeats for Cinematic Crumb', () => {
    const { id, pad, delayMs } = cinematicKit;
    const saved = getToasterPresetDeviceState(id);
    expect(saved).not.toBeNull();
    const wet = render(saved, pad);
    const dry = render(saved, pad, 'send off');
    const once = render(saved, pad, 'feedback off');
    const delayFrame = Math.round((delayMs / 1000) * sampleRate);

    for (const side of [0, 1] as const) {
        const echo = wet[side].map((sample, frame) => sample - dry[side][frame]!);
        const firstEcho = peak(echo, delayFrame - 1, delayFrame + 2048);
        const feedback = wet[side].map((sample, frame) => sample - once[side][frame]!);
        expect(peak(feedback, 0, 2 * delayFrame - 2)).toBe(0);
        const second = peak(feedback, 2 * delayFrame - 2, 2 * delayFrame + 2048);
        const third = peak(feedback, 3 * delayFrame - 3, 3 * delayFrame + 2048);
        expect(second).toBeGreaterThan(firstEcho * 0.12);
        expect(second).toBeLessThan(firstEcho * 0.4);
        expect(third).toBeGreaterThan(second * 0.12);
        expect(third).toBeLessThan(second * 0.4);
        expect(peak(feedback, 4 * delayFrame - 4)).toBeLessThan(firstEcho * 0.05);
    }
});

it.each(kits)('plays saved $name kits with either zero or absent delay state dry', ({ id, name, pad }) => {
    const saved = getToasterPresetDeviceState(id);
    const kit = saved?.data.kit;
    if (!saved || !kit || typeof kit !== 'object' || Array.isArray(kit)) {
        throw new Error('Expected a serialized factory kit');
    }
    const { delayTime: _time, delayMix: _mix, delayFeedback: _feedback, ...legacy } = kit;
    expect(legacy.name).toBe(name);
    const exactZero = { ...saved, data: { kit: { ...legacy, delayTime: 375, delayMix: 0, delayFeedback: 0.35 } } };
    const missingFields = { ...saved, data: { kit: legacy } };
    const expected = render(saved, pad, 'send off');
    for (const oldState of [exactZero, missingFields]) {
        const actual = render(oldState, pad);
        for (const side of [0, 1] as const) {
            expect(peak(actual[side].map((sample, frame) => sample - expected[side][frame]!))).toBe(0);
        }
    }
});

it('plays a device with no stored chunk as the default kit', () => {
    const missing = render(undefined, 0);
    const defaultState = render(null, 0);
    for (const side of [0, 1] as const) {
        expect(peak(missing[side])).toBeGreaterThan(0.01);
        expect(peak(missing[side].map((sample, frame) => sample - defaultState[side][frame]!))).toBe(0);
    }
});
