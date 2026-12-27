import { describe, expect, it, vi } from 'vitest';

import { captureOfflineToaster, getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { shippedWasmModule } from '../testing/shippedWasmModules';
import { initSync, ToasterInstance } from '../wasm/daw_dsp.js';

const DEVICE_ID = 'toaster-rye-test';
const CLOSED_HAT = 2;
const OPEN_HAT = 3;
const CLAP = 4;
const SAMPLE_RATE = 48_000;
const BLOCK_FRAMES = 128;
const OUT_CHANNEL_STRIDE = 4096;
const RENDER_FRAMES = 8192;
const RELEASE_FRAME = 3072;
const TAIL_START = 4096;

const wasm = initSync({ module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm') });

type ReplayMessage =
    { type: 'param'; name: string; value: number } | { type: 'padParam'; pad: number; name: string; value: number };

function ryeSnapshots() {
    const factory = getToasterPresetDeviceState('909-punchy');
    if (!factory) {
        throw new Error('Expected Rye 909 factory state');
    }
    const { kit } = captureOfflineToaster({ deviceId: DEVICE_ID, deviceState: factory });
    // The saved format carries full pad definitions. Recreate the three old
    // definitions on the same kit controls to compare the engine models alone.
    const legacyPads = kit.pads.map((pad, index) => {
        switch (index) {
            case CLOSED_HAT:
                return { ...pad, engineType: 'hihat-closed', engineParams: {} };
            case OPEN_HAT:
                return { ...pad, engineType: 'hihat-open', engineParams: {} };
            case CLAP:
                return { ...pad, engineType: 'clap', engineParams: {} };
            default:
                return pad;
        }
    });
    const {
        circuitCrunch: _circuitCrunch,
        modalVoicing: _modalVoicing,
        percussionShaping: _percussionShaping,
        voiceCalibration: _voiceCalibration,
        ...savedKit
    } = kit;
    const legacy = { ...factory, data: { kit: { ...savedKit, pads: legacyPads } } };
    const outgoing = {
        ...factory,
        data: {
            kit: {
                ...kit,
                pads: legacyPads.map((pad, index) => {
                    if (index === CLOSED_HAT) {
                        return { ...pad, engineType: 'hihat-open' };
                    }
                    if (index === OPEN_HAT) {
                        return { ...pad, engineType: 'hihat-closed' };
                    }
                    return pad;
                }),
            },
        },
    };
    const legacy909 = {
        ...factory,
        data: {
            kit: {
                ...savedKit,
                pads: kit.pads.map((pad, index) => {
                    if (index === CLOSED_HAT) {
                        return { ...pad, engineType: 'hihat-909', engineParams: { open: 0 } };
                    }
                    if (index === OPEN_HAT) {
                        return { ...pad, engineType: 'hihat-909', engineParams: { open: 1 } };
                    }
                    return pad;
                }),
            },
        },
    };
    // Restore from detached copies of the legacy device-state payloads.
    const savedLegacy808 = structuredClone(legacy);
    const savedLegacy909 = structuredClone(legacy909);
    return { factory, savedLegacy808, savedLegacy909, outgoing };
}

function withHatTone(snapshot: { version: number }, pad: number, tone: number, legacySource = false) {
    const { kit } = captureOfflineToaster({ deviceId: DEVICE_ID, deviceState: snapshot });
    const pads = kit.pads.map((state, index) => {
        if (index !== pad) {
            return state;
        }
        const engineParams = legacySource ? { ...state.engineParams, cymbal_source: 0 } : state.engineParams;
        return { ...state, tone, engineParams };
    });
    return { ...snapshot, data: { kit: { ...kit, pads } } };
}

function applySnapshot(engine: ToasterInstance, deviceState: unknown, expectedMessage?: ReplayMessage): void {
    const { port1, port2 } = new MessageChannel();
    const replay = vi.spyOn(port1, 'postMessage').mockImplementation((message: ReplayMessage) => {
        if (message.type === 'param') {
            engine.set_param(message.name, message.name === 'delay_time' ? message.value / 1000 : message.value);
            return;
        }
        engine.set_pad_param(message.pad, message.name, message.value);
    });
    try {
        prepareOfflineToaster({ deviceId: DEVICE_ID, deviceState, port: port1 });
        if (expectedMessage) {
            expect(replay).toHaveBeenCalledWith(expectedMessage);
        }
    } finally {
        replay.mockRestore();
        port1.close();
        port2.close();
    }
}

type RenderOptions = { release?: 'choke' | 'note-off'; expectedTone?: number };

function render(
    snapshots: readonly unknown[],
    pad: number,
    { release, expectedTone }: RenderOptions = {}
): Float32Array {
    const engine = new ToasterInstance(SAMPLE_RATE, 16);
    try {
        const finalSnapshot = snapshots.at(-1);
        for (const snapshot of snapshots.slice(0, -1)) {
            applySnapshot(engine, snapshot);
            engine.note_on(pad, 100, 60);
            engine.note_off(pad);
            engine.process(OUT_CHANNEL_STRIDE);
        }
        let expectedToneMessage: ReplayMessage | undefined;
        if (expectedTone !== undefined) {
            expectedToneMessage = { type: 'padParam', pad, name: 'tone', value: expectedTone };
        }
        applySnapshot(engine, finalSnapshot, expectedToneMessage);
        // Read the pad's isolated tap so the new closed note cannot mask a
        // failed choke of the held open note in the stereo sum.
        engine.set_pad_dry_routed(pad, true);
        engine.note_on(pad, 100, 60);
        const output = new Float32Array(RENDER_FRAMES * 2);
        const channel = 2 + pad * 2;
        for (let frame = 0; frame < RENDER_FRAMES; frame += BLOCK_FRAMES) {
            if (frame === RELEASE_FRAME && release === 'choke') {
                engine.note_on(CLOSED_HAT, 100, 60);
            }
            if (frame === RELEASE_FRAME && release === 'note-off') {
                engine.note_off(pad);
            }
            const base = engine.process(BLOCK_FRAMES);
            const left = base + channel * OUT_CHANNEL_STRIDE * Float32Array.BYTES_PER_ELEMENT;
            const right = left + OUT_CHANNEL_STRIDE * Float32Array.BYTES_PER_ELEMENT;
            output.set(new Float32Array(wasm.memory.buffer, left, BLOCK_FRAMES), frame);
            output.set(new Float32Array(wasm.memory.buffer, right, BLOCK_FRAMES), RENDER_FRAMES + frame);
        }
        expect(engine.get_nan_flush_count()).toBe(0);
        return output;
    } finally {
        engine.free();
    }
}

function rms(pcm: Float32Array): number {
    return Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length);
}

function attackSpectrum(pcm: Float32Array) {
    const attack = pcm
        .subarray(0, 1024)
        .map((sample, index, frames) => sample * (0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (frames.length - 1))));
    let total = 0;
    let weighted = 0;
    let below1k = 0;
    let above4k = 0;
    for (let bin = 0; bin <= attack.length / 2; bin++) {
        let real = 0;
        let imaginary = 0;
        for (const [frame, sample] of attack.entries()) {
            const phase = (2 * Math.PI * bin * frame) / attack.length;
            real += sample * Math.cos(phase);
            imaginary += sample * Math.sin(phase);
        }
        const energy = real * real + imaginary * imaginary;
        const frequency = (bin * SAMPLE_RATE) / attack.length;
        total += energy;
        weighted += energy * frequency;
        if (frequency < 1_000) {
            below1k += energy;
        }
        if (frequency >= 4_000) {
            above4k += energy;
        }
    }
    return { centroid: weighted / total, lowPower: below1k / total, highPower: above4k / total };
}

describe('Rye 909 factory pads through offline preparation and shipped Toaster WASM', () => {
    it.each([
        ['closed hat', CLOSED_HAT],
        ['open hat', OPEN_HAT],
        ['clap', CLAP],
    ] as const)('renders a distinct 909 %s and restores the old pad after a kit switch', (_name, pad) => {
        const { factory, savedLegacy808, outgoing } = ryeSnapshots();
        const current = render([factory], pad);
        const legacy = render([savedLegacy808], pad);

        expect(current.every((sample) => Number.isFinite(sample) && Math.abs(sample) <= 1)).toBe(true);
        expect(rms(current)).toBeGreaterThan(0.005);
        expect(rms(legacy)).toBeGreaterThan(0.005);
        expect(rms(current.map((sample, frame) => sample - legacy[frame]!))).toBeGreaterThan(0.01);
        expect(render([outgoing, factory], pad)).toEqual(current);
        expect(render([factory, savedLegacy808], pad)).toEqual(legacy);
    });

    it.each([CLOSED_HAT, OPEN_HAT])(
        'voices pad %i with bright cymbal content and restores the saved legacy 909 hat',
        (pad) => {
            const { factory, savedLegacy909 } = ryeSnapshots();
            const current = render([factory], pad);
            const legacy = render([savedLegacy909], pad);
            const currentAttack = attackSpectrum(current);
            const legacyAttack = attackSpectrum(legacy);

            // Require a bright attack with substantial high-band content. A
            // quiet render or the original low oscillator bank cannot pass.
            expect(currentAttack.centroid).toBeGreaterThan(3_000);
            expect(currentAttack.lowPower).toBeLessThan(0.2);
            expect(currentAttack.highPower).toBeGreaterThan(0.2);
            expect(legacyAttack.lowPower).toBeGreaterThan(0.5);
            expect(render([savedLegacy909, factory], pad)).toEqual(current);
            expect(render([factory, savedLegacy909], pad)).toEqual(legacy);
        }
    );

    it.each([CLOSED_HAT, OPEN_HAT])('brightens Rye 909 hat pad %i as Tone rises', (pad) => {
        const { factory, savedLegacy808 } = ryeSnapshots();
        const renderTone = (snapshot: { version: number }, tone: number) =>
            render([withHatTone(snapshot, pad, tone)], pad, { expectedTone: tone });

        const classicDark = renderTone(savedLegacy808, 0);
        const classicBright = renderTone(savedLegacy808, 1);
        expect(rms(classicDark.map((sample, frame) => sample - classicBright[frame]!))).toBeGreaterThan(0.002);

        const dark = renderTone(factory, 0);
        const middle = renderTone(factory, 0.5);
        const bright = renderTone(factory, 1);
        for (const pcm of [dark, middle, bright]) {
            expect(pcm.every((sample) => Number.isFinite(sample) && Math.abs(sample) <= 1)).toBe(true);
            expect(rms(pcm)).toBeGreaterThan(0.005);
        }
        expect(rms(dark.map((sample, frame) => sample - bright[frame]!))).toBeGreaterThan(0.01);
        const darkCentroid = attackSpectrum(dark).centroid;
        const midCentroid = attackSpectrum(middle).centroid;
        const brightCentroid = attackSpectrum(bright).centroid;
        expect(midCentroid).toBeGreaterThan(darkCentroid + 80);
        expect(brightCentroid).toBeGreaterThan(midCentroid + 80);
    });

    it.each([CLOSED_HAT, OPEN_HAT])('keeps saved unflagged 909 hat pad %i independent of Tone', (pad) => {
        const { factory, savedLegacy909 } = ryeSnapshots();
        const savedDark = withHatTone(savedLegacy909, pad, 0);
        const savedBright = withHatTone(savedLegacy909, pad, 1);
        const explicitLegacy = withHatTone(savedLegacy909, pad, 1, true);
        const legacy = render([savedDark], pad, { expectedTone: 0 });
        const brightFactory = withHatTone(factory, pad, 1);

        expect(rms(legacy)).toBeGreaterThan(0.005);
        expect(render([savedBright], pad, { expectedTone: 1 })).toEqual(legacy);
        expect(render([brightFactory, savedDark], pad, { expectedTone: 0 })).toEqual(legacy);
        expect(render([brightFactory, explicitLegacy], pad, { expectedTone: 1 })).toEqual(legacy);
    });

    it('lets the open hat outlast the closed hat and releases it on closed-hat choke or note-off', () => {
        const { factory } = ryeSnapshots();
        const closed = render([factory], CLOSED_HAT);
        const open = render([factory], OPEN_HAT);
        const choked = render([factory], OPEN_HAT, { release: 'choke' });
        const released = render([factory], OPEN_HAT, { release: 'note-off' });
        const tail = (pcm: Float32Array) => rms(pcm.subarray(TAIL_START, RENDER_FRAMES));

        expect(tail(open)).toBeGreaterThan(tail(closed) * 2);
        expect(tail(open)).toBeGreaterThan(0.01);
        expect(choked.subarray(0, RELEASE_FRAME)).toEqual(open.subarray(0, RELEASE_FRAME));
        expect(released.subarray(0, RELEASE_FRAME)).toEqual(open.subarray(0, RELEASE_FRAME));
        expect(tail(choked)).toBeLessThan(tail(open) * 0.1);
        expect(tail(released)).toBeLessThan(tail(open) * 0.1);
    });
});
