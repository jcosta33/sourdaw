import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vitest';

import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { initSync, ToasterInstance } from '../../wasm/daw_dsp.js';

const wasm = initSync({ module: new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm'))) });
const frames = 128;
const rate = 48_000;

function render(preset: string, pad: number, velocity = 100, tone?: number): Float32Array[] {
    const state = getToasterPresetDeviceState(preset);
    if (!state) {
        throw new Error(`Missing factory kit ${preset}`);
    }
    const toaster = new ToasterInstance(rate, 16);
    const channel = new MessageChannel();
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
                throw new Error('Unexpected Toaster message');
            }
            if (message.type === 'param') {
                toaster.set_param(message.name, message.name === 'delay_time' ? message.value / 1000 : message.value);
            } else if (message.type === 'padParam' && 'pad' in message && typeof message.pad === 'number') {
                let value = message.value;
                if (message.name === 'send_reverb' || message.name === 'send_delay') {
                    value = 0;
                } else if (message.pad === pad && message.name === 'tone' && tone !== undefined) {
                    value = tone;
                }
                toaster.set_pad_param(message.pad, message.name, value);
            } else {
                throw new Error('Unexpected Toaster message type');
            }
        });
        prepareOfflineToaster({ deviceId: 'toaster', deviceState: state, port: channel.port1 });
        toaster.note_on(pad, velocity, 60);
        const pcm = [new Float32Array(rate), new Float32Array(rate)];
        for (let offset = 0; offset < rate; offset += frames) {
            const left = toaster.process(frames);
            const count = Math.min(frames, rate - offset);
            pcm[0]!.set(new Float32Array(wasm.memory.buffer, left, count), offset);
            pcm[1]!.set(new Float32Array(wasm.memory.buffer, toaster.get_right_ptr(), count), offset);
        }
        return pcm;
    } finally {
        channel.port1.close();
        channel.port2.close();
        toaster.free();
    }
}

function rms(channel: Float32Array, start: number, end: number): number {
    const samples = channel.subarray(start * 48, end * 48);
    return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
}

function attackDifference(channel: Float32Array): number {
    let energy = 0;
    let difference = 0;
    let previous = 0;
    for (const sample of channel.subarray(0, 480)) {
        energy += sample * sample;
        difference += (sample - previous) ** 2;
        previous = sample;
    }
    return Math.sqrt(difference / energy);
}

it('renders distinct drum bodies and short snap attacks from the factory kit state', () => {
    const taiko = render('cinematic-perc', 1);
    const impact = render('cinematic-perc', 3);
    const festival = render('edm-festival', 5);
    const cinematicSnap = render('cinematic-perc', 4);
    const trapSnap = render('trap-heavy', 5);
    for (let channel = 0; channel < 2; channel++) {
        for (const hit of [taiko, impact, festival, cinematicSnap, trapSnap]) {
            const samples = hit[channel]!;
            expect(samples.every(Number.isFinite)).toBe(true);
            expect(Math.max(...samples.subarray(0, 480).map(Math.abs))).toBeGreaterThan(0.01);
        }
        expect(rms(taiko[channel]!, 50, 100)).toBeGreaterThan(0.005);
        for (const snap of [cinematicSnap, trapSnap]) {
            expect(rms(snap[channel]!, 50, 100)).toBeLessThan(rms(snap[channel]!, 0, 10) * 0.1);
        }
        expect(attackDifference(impact[channel]!)).toBeGreaterThan(attackDifference(taiko[channel]!) + 0.15);
        const festivalDecay = rms(festival[channel]!, 500, 1000) / rms(festival[channel]!, 50, 100);
        const cinematicDecay = rms(impact[channel]!, 500, 1000) / rms(impact[channel]!, 50, 100);
        expect(festivalDecay).toBeLessThan(cinematicDecay * 0.7);
        expect(attackDifference(festival[channel]!)).toBeGreaterThan(attackDifference(impact[channel]!) + 0.3);
        expect(attackDifference(cinematicSnap[channel]!)).toBeGreaterThan(attackDifference(trapSnap[channel]!) + 0.15);
    }
    const fmPads = [
        ['trap-heavy', 5],
        ['edm-festival', 5],
        ['cinematic-perc', 3],
        ['cinematic-perc', 4],
    ] as const;
    for (const [preset, pad] of [...fmPads, ['cinematic-perc', 1] as const]) {
        for (const channel of render(preset, pad, 127)) {
            expect(Math.max(...channel.map(Math.abs))).toBeLessThan(1);
        }
    }
    for (const [preset, pad] of fmPads) {
        expect(render(preset, pad, 100, 0.25)[0]).not.toEqual(render(preset, pad)[0]);
    }
});
