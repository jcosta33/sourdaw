import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { isRecord } from '#/utils/structuralEquality';

import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { installWorkletGlobals, makeChannels } from '../../../testing/wasmViewGrowthHarness';
import { computeLevainZoneTables } from '../../../transformers/computeLevainZoneTables';

const root = resolve(process.cwd(), 'public/samples/levain/violin-1');
const wasm = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));
type Zone = {
    file: string;
    loKey: number;
    hiKey: number;
    loVel: number;
    hiVel: number;
    micId: number;
    isRelease: boolean;
};
type Manifest = { articulations: { type: string; id: number; zones: Zone[] }[] };
function isZone(value: unknown): value is Zone {
    return (
        isRecord(value) &&
        typeof value.file === 'string' &&
        typeof value.loKey === 'number' &&
        typeof value.hiKey === 'number' &&
        typeof value.loVel === 'number' &&
        typeof value.hiVel === 'number' &&
        typeof value.micId === 'number' &&
        typeof value.isRelease === 'boolean'
    );
}

function isManifest(value: unknown): value is Manifest {
    return (
        isRecord(value) &&
        Array.isArray(value.articulations) &&
        value.articulations.every(
            (art: unknown) =>
                isRecord(art) &&
                typeof art.type === 'string' &&
                typeof art.id === 'number' &&
                Array.isArray(art.zones) &&
                art.zones.every(isZone)
        )
    );
}

function readManifest(path: string): Manifest {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isManifest(value)) {
        throw new Error(`Invalid fixture manifest: ${path}`);
    }
    return value;
}

const manifest = readManifest(resolve(root, 'manifest.json'));
type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

function decodeWav(data: ArrayBuffer): AudioBuffer {
    const view = new DataView(data);
    let offset = 12;
    let channels = 0,
        rate = 0,
        bits = 0,
        format = 0,
        start = 0,
        size = 0;
    while (offset + 8 <= data.byteLength) {
        const name = String.fromCharCode(...new Uint8Array(data, offset, 4));
        const length = view.getUint32(offset + 4, true);
        if (name === 'fmt ') {
            format = view.getUint16(offset + 8, true);
            channels = view.getUint16(offset + 10, true);
            rate = view.getUint32(offset + 12, true);
            bits = view.getUint16(offset + 22, true);
        }
        if (name === 'data') {
            start = offset + 8;
            size = length;
            break;
        }
        offset += 8 + length + (length % 2);
    }
    if (format !== 1 || bits !== 16 || channels !== 2 || rate !== 44100 || start === 0) {
        throw new Error('Unexpected fixture WAV');
    }
    const frames = size / (channels * 2);
    const samples = Array.from({ length: channels }, () => new Float32Array(frames));
    for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channels; c++) {
            samples[c]![i] = view.getInt16(start + (i * channels + c) * 2, true) / 32768;
        }
    }
    return {
        numberOfChannels: channels,
        length: frames,
        sampleRate: rate,
        getChannelData: (channel: number) => samples[channel]!,
    } as AudioBuffer;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

async function renderBank(
    zero: boolean,
    fallback: boolean | undefined = undefined,
    cc = 0,
    notes: [number, number][] = [93, 96].flatMap((note) =>
        [1, 63, 64, 127].map((velocity): [number, number] => [note, velocity])
    )
) {
    vi.resetModules();
    const { captureOfflineLevain, prepareOfflineLevain } = await import('#/modules/Levain/useCases');
    const { configureLevainZoneTableBuilder } = await import('#/modules/Levain/ports');
    const pizz = manifest.articulations.find((art) => art.type === 'pizzicato')!;
    const selected = pizz.zones.filter((zone) => [93, 96].some((note) => note >= zone.loKey && note <= zone.hiKey));
    const trimmed = { ...manifest, articulations: [{ ...pizz, zones: selected }] };
    configureLevainZoneTableBuilder(async (request) =>
        computeLevainZoneTables(wasm, fallback === undefined ? request : { ...request, velocityFallback: fallback })
    );
    const { registry } = installWorkletGlobals<Processor>();
    vi.stubGlobal('sampleRate', 44100);
    await importWorkletProcessor('levain-processor');
    const Ctor = registry.get('levain-processor')!;
    const processor = new Ctor({ processorOptions: { wasmModule: wasm } });
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const port = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage(data: unknown) {
            processor.port.onmessage?.({ data });
        },
        addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
            if (type === 'message') {
                listeners.add(listener);
            }
        },
        removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
            if (type === 'message') {
                listeners.delete(listener);
            }
        },
        close() {},
    };
    const disposal = { done: false };
    processor.port.postMessage.mockImplementation((data: unknown) => {
        if (
            typeof data === 'object' &&
            data !== null &&
            'type' in data &&
            data.type === 'disposedBanksReleased' &&
            'done' in data &&
            data.done === true
        ) {
            disposal.done = true;
        }
        const event = { data } as MessageEvent;
        port.onmessage?.(event);
        for (const listener of listeners) {
            if (typeof listener === 'function') {
                listener(event);
            } else {
                listener.handleEvent(event);
            }
        }
    });
    class DecodeContext {
        decodeAudioData = async (data: ArrayBuffer) => {
            const decoded = decodeWav(data);
            if (zero) {
                for (let c = 0; c < decoded.numberOfChannels; c++) {
                    decoded.getChannelData(c).fill(0);
                }
            }
            return decoded;
        };
    }
    vi.stubGlobal('OfflineAudioContext', DecodeContext);
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            if (url.endsWith('/manifest.json')) {
                return new Response(JSON.stringify(trimmed), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            const file = readFileSync(resolve(root, url.split('/').at(-1)!));
            return new Response(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), {
                status: 200,
                headers: { 'content-type': 'audio/wav' },
            });
        })
    );
    port.postMessage({ type: 'init' });
    const captured = captureOfflineLevain({ deviceId: 'velocity-test', state: null });
    captured.patch.instrumentId = 'violin-1';
    await prepareOfflineLevain({ deviceId: 'velocity-test', port: port as unknown as MessagePort, captured });
    port.postMessage({ type: 'cc', cc: 1, value: cc });
    let frame = 0;
    function sound(note: number, velocity: number) {
        port.postMessage({ type: 'allNotesOff' });
        const drain = makeChannels(2, 128);
        for (let block = 0; block < 2000; block++) {
            vi.stubGlobal('currentFrame', frame);
            frame += 128;
            processor.process([], [drain]);
        }
        port.postMessage({ type: 'noteOn', note, velocity, articulationId: pizz.id });
        const output: number[] = [];
        for (let block = 0; block < 8; block++) {
            vi.stubGlobal('currentFrame', frame);
            frame += 128;
            const channels = makeChannels(2, 128);
            expect(processor.process([], [channels])).toBe(true);
            for (const channel of channels) {
                output.push(...channel);
            }
        }
        return output;
    }
    const output = notes.map(([note, velocity]) => sound(note, velocity));
    port.postMessage({ type: 'dispose' });
    for (let step = 0; step < 1000 && !disposal.done; step++) {
        port.postMessage({ type: 'releaseDisposedBanks' });
    }
    expect(disposal.done).toBe(true);
    return output;
}

it('sounds the recorded pizzicato at all velocities', async () => {
    const recorded = await renderBank(false, undefined, 64);
    const silent = await renderBank(true, undefined, 64);
    const deltas = recorded.map((samples, i) =>
        Math.max(...samples.map((sample, j) => Math.abs(sample - silent[i]![j]!)))
    );
    for (const [index, delta] of deltas.entries()) {
        const note = index < 4 ? 93 : 96;
        const velocity = [1, 63, 64, 127][index % 4];
        if (velocity === undefined) {
            throw new Error(`Missing velocity for case ${index}`);
        }
        expect(delta, `note ${note} velocity ${velocity}`).toBeGreaterThan(1e-5);
    }
}, 30000);

it('preserves authored high-velocity PCM and round robin at both CC1 extremes', async () => {
    const notes: [number, number][] = [
        [93, 127],
        [93, 127],
        [96, 64],
    ];
    for (const cc of [0, 127]) {
        const authored = await renderBank(false, false, cc, notes);
        const covered = await renderBank(false, undefined, cc, notes);
        for (const [index, [note, velocity]] of notes.entries()) {
            expect(covered[index], `CC1 ${cc}, note ${note}, velocity ${velocity}, strike ${index + 1}`).toEqual(
                authored[index]
            );
        }
    }
}, 30000);

it('covers attack keys across every shipped manifest without altering authored candidates', () => {
    const bankRoot = resolve(process.cwd(), 'public/samples/levain');
    const manifests: string[] = [];
    for (const entry of readdirSync(bankRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            const path = resolve(bankRoot, entry.name, 'manifest.json');
            if (existsSync(path)) {
                manifests.push(path);
            }
        }
    }
    expect(manifests.length).toBeGreaterThan(0);
    for (const path of manifests) {
        const bank = readManifest(path);
        const zones = bank.articulations.flatMap((art) =>
            art.zones.map((zone) => ({
                zoneId: 0,
                articulationId: art.id,
                micId: zone.micId,
                loKey: zone.loKey,
                hiKey: zone.hiKey,
                loVel: zone.loVel,
                hiVel: zone.hiVel,
                isRelease: zone.isRelease,
            }))
        );
        for (const [index, zone] of zones.entries()) {
            zone.zoneId = index;
        }
        const numArticulations = Math.max(...bank.articulations.map((art) => art.id)) + 1;
        const numMics = Math.max(...zones.map((zone) => zone.micId)) + 1;
        const request = { zones, numArticulations, numMics };
        const raw = computeLevainZoneTables(wasm, request);
        const covered = computeLevainZoneTables(wasm, { ...request, velocityFallback: true });
        const keys = new Set<string>();
        for (const zone of zones) {
            if (!zone.isRelease) {
                for (let key = zone.loKey; key <= zone.hiKey; key++) {
                    keys.add(`${zone.articulationId},${zone.micId},${key}`);
                }
            }
        }
        function candidates(table: typeof raw, slot: number) {
            const offset = (table.lut[slot * 2] ?? 0) & 0x7fffffff;
            const count = table.lut[slot * 2 + 1] ?? 0;
            return Array.from(table.arena.subarray(offset, offset + count));
        }
        for (const key of keys) {
            const [art, mic, note] = key.split(',').map(Number) as [number, number, number];
            const group = ((art * numMics + mic) * 128 + note) * 16;
            for (let velocity = 1; velocity <= 127; velocity++) {
                const bucket = Math.floor(velocity / 8);
                const slot = group + bucket;
                const before = candidates(raw, slot);
                const actual = candidates(covered, slot);
                let expected = before;
                if (before.length === 0) {
                    const nearest = Array.from({ length: 16 }, (_, i) => i)
                        .sort((a, b) => Math.abs(a - bucket) - Math.abs(b - bucket) || a - b)
                        .map((i) => candidates(raw, group + i).filter((id) => !zones[id]!.isRelease))
                        .find((ids) => ids.length > 0);
                    expected = nearest ?? [];
                }
                if (!actual.some((id) => !zones[id]!.isRelease) || actual.join(',') !== expected.join(',')) {
                    throw new Error(
                        `${path} art=${art} mic=${mic} note=${note} velocity=${velocity} expected=${expected.join(',')} actual=${actual.join(',')}`
                    );
                }
                if (
                    before.length > 0 &&
                    (raw.lut[slot * 2] !== covered.lut[slot * 2] || raw.lut[slot * 2 + 1] !== covered.lut[slot * 2 + 1])
                ) {
                    throw new Error(
                        `${path} changed authored reference art=${art} mic=${mic} note=${note} velocity=${velocity}`
                    );
                }
            }
        }
    }
}, 30000);

it('sounds both borrowed A6 strikes at velocity 63 with CC1 at zero', async () => {
    const notes: [number, number][] = [
        [93, 63],
        [93, 63],
    ];
    const recorded = await renderBank(false, undefined, 0, notes);
    const zero = await renderBank(true, undefined, 0, notes);
    for (const [i, samples] of recorded.entries()) {
        const delta = Math.max(...samples.map((sample, j) => Math.abs(sample - zero[i]![j]!)));
        expect(delta, `borrowed A6 strike ${i + 1}`).toBeGreaterThan(1e-5);
    }
}, 30000);

it('sounds the authored high A6 recording with CC1 at midpoint', async () => {
    const notes: [number, number][] = [
        [93, 127],
        [93, 127],
    ];
    const recorded = await renderBank(false, false, 64, notes);
    const zero = await renderBank(true, false, 64, notes);
    for (const [i, samples] of recorded.entries()) {
        const delta = Math.max(...samples.map((sample, j) => Math.abs(sample - zero[i]![j]!)));
        expect(delta, `authored A6 strike ${i + 1}`).toBeGreaterThan(1e-5);
    }
}, 30000);
