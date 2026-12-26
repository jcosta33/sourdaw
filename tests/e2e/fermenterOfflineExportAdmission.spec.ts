import { env } from 'node:process';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

test.use({ headless: true, launchOptions: { args: ['--enable-automation', '--mute-audio'] } });

test('real Fermenter mixdown admits the complete note plan before rendering', async ({ browser, page }) => {
    test.setTimeout(180_000);
    const session = await browser.newBrowserCDPSession();
    try {
        const { arguments: args } = await session.send('Browser.getBrowserCommandLine');
        expect(args.some((arg) => arg === '--headless' || arg.startsWith('--headless='))).toBe(true);
        expect(args).toContain('--mute-audio');
        expect(args).toContain('--enable-automation');
    } finally {
        await session.detach();
    }
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        if (message.type() === 'error') {
            errors.push(message.text());
        }
    });
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await page
        .getByRole('dialog', { name: 'Fermenter', exact: true })
        .getByRole('button', { name: 'Close Fermenter', exact: true })
        .click();

    const result = await page.evaluate(async (url) => {
        const { arrangement, audio, command, crdt, midi, resizeMidiNote }: typeof import('./persistedHydrationEntry') =
            await import(url);
        const track = arrangement.trackStore.value?.tracks.find((row) =>
            row.devices.some((device) => device.type === 'fermenter')
        );
        if (!track) {
            throw new Error('Fermenter track missing');
        }
        const clipId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addClip',
            payload: {
                id: clipId,
                trackId: track.id,
                name: 'Fermenter admission',
                startBeat: 0,
                endBeat: 4,
                type: 'midi',
            },
        });
        await command.executeAppAction({
            type: 'addNotes',
            payload: { clipId, notes: [{ pitch: 60, velocity: 100, startBeat: 0.5, duration: 0.18 }] },
        });
        crdt.settlePendingProjectWritesAndCaptureRevision();
        const notes = midi.midiStore.value?.notesByClipId[clipId];
        if (notes?.length !== 1) {
            throw new Error('Expected one saved note');
        }
        const noteId = notes[0].id;
        const deviceId = track.devices.find((device) => device.type === 'fermenter')?.id;
        const rawDevice = () =>
            crdt
                .getCrdtDoc<{ tracks: NonNullable<typeof arrangement.trackStore.value> }>('root')
                ?.tracks.tracks.find((row) => row.id === track.id)
                ?.devices.find((device) => device.id === deviceId);
        const initialDevice = rawDevice();
        if (!initialDevice) {
            throw new Error('Missing saved Fermenter');
        }
        const patch = JSON.stringify([initialDevice.deviceState, initialDevice.parameterValues]);
        function checkFixture(duration: number): void {
            const saved = midi.midiStore.value?.notesByClipId[clipId];
            const cc = midi.midiStore.value?.ccByClipId[clipId] ?? [];
            const device = rawDevice();
            if (
                saved?.length !== 1 ||
                saved[0].duration !== duration ||
                saved[0].startBeat !== 0.5 ||
                saved[0].pitch !== 60 ||
                saved[0].velocity !== 100 ||
                cc.length > 0 ||
                !device ||
                JSON.stringify([device.deviceState, device.parameterValues]) !== patch
            ) {
                throw new Error('Saved Fermenter fixture changed');
            }
        }
        function firstDifferences(released: AudioBuffer, held: AudioBuffer): number[] {
            if (
                released.length !== held.length ||
                released.numberOfChannels !== held.numberOfChannels ||
                released.sampleRate !== held.sampleRate
            ) {
                throw new Error('Incompatible release comparison buffers');
            }
            return Array.from({ length: released.numberOfChannels }, (_, channel) => {
                const a = released.getChannelData(channel);
                const b = held.getChannelData(channel);
                for (let frame = 0; frame < a.length; frame++) {
                    if (a[frame] !== b[frame]) {
                        return frame;
                    }
                }
                return -1;
            });
        }
        const render = (abortSignal?: AbortSignal) =>
            audio.renderOffline({ durationBeats: 4, sampleRate: 48_000, tailSeconds: 0.25, abortSignal });
        async function measure(buffer: AudioBuffer) {
            const channels = await Promise.all(
                Array.from({ length: buffer.numberOfChannels }, async (_, channel) => {
                    const samples = buffer.getChannelData(channel);
                    if (
                        !samples.every(Number.isFinite) ||
                        samples.subarray(0, Math.floor(0.24 * buffer.sampleRate)).some((sample) => sample !== 0)
                    ) {
                        throw new Error('Non-finite audio or unexpected pre-onset signal');
                    }
                    const hash = Array.from(
                        new Uint8Array(
                            await crypto.subtle.digest(
                                'SHA-256',
                                new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
                            )
                        ),
                        (byte) => byte.toString(16).padStart(2, '0')
                    ).join('');
                    const rms = (start: number, end: number) => {
                        const segment = samples.subarray(
                            Math.floor(start * buffer.sampleRate),
                            Math.floor(end * buffer.sampleRate)
                        );
                        let energy = 0;
                        for (const sample of segment) {
                            energy += sample * sample;
                        }
                        return Math.sqrt(energy / segment.length);
                    };
                    return {
                        hash,
                        onset: rms(0.26, 0.32),
                        middle: rms(0.45, 0.65),
                        later: rms(0.78, 0.95),
                        tail: rms(1.2, 1.4),
                    };
                })
            );
            return { rate: buffer.sampleRate, length: buffer.length, channels };
        }
        checkFixture(0.18);
        const shortBuffer = await render();
        const short = await measure(shortBuffer);
        checkFixture(0.18);
        const repeat = await measure(await render());
        const NativeNode = AudioWorkletNode;
        const nativeStart = OfflineAudioContext.prototype.startRendering;
        const contexts = new WeakSet<OfflineAudioContext>();
        const admitted = new WeakSet<OfflineAudioContext>();
        type Held = { release: () => void; simulateInitReady: () => void; fail: () => void; notes: unknown };
        let held = Promise.withResolvers<Held>();
        let transparent = true;
        const plans: unknown[] = [];
        let starts = 0;
        let acks = 0;
        window.AudioWorkletNode = class extends NativeNode {
            constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                super(context, name, options);
                if (!(context instanceof OfflineAudioContext) || name !== 'fermenter-processor') {
                    return;
                }
                contexts.add(context);
                const port = this.port;
                const send = port.postMessage.bind(port);
                port.postMessage = (message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) => {
                    const forward = () => {
                        if (Array.isArray(transfer)) {
                            send(message, transfer);
                        } else {
                            send(message, transfer);
                        }
                    };
                    if (
                        message &&
                        typeof message === 'object' &&
                        'type' in message &&
                        message.type === 'admit-offline-fermenter-notes' &&
                        'notes' in message
                    ) {
                        if (transparent) {
                            plans.push(message.notes);
                            forward();
                            return;
                        }
                        held.resolve({
                            release: forward,
                            simulateInitReady: () =>
                                port.dispatchEvent(
                                    new MessageEvent('message', {
                                        data: { type: 'ready' },
                                    })
                                ),
                            fail: () =>
                                port.dispatchEvent(
                                    new MessageEvent('message', {
                                        data: { type: 'error', message: 'Fermenter fixture processor failed' },
                                    })
                                ),
                            notes: message.notes,
                        });
                        return;
                    }
                    forward();
                };
                port.addEventListener('message', ({ data }: MessageEvent<{ type: string }>) => {
                    if (data.type === 'offline-fermenter-notes-admitted') {
                        admitted.add(context);
                        acks++;
                    }
                });
            }
        };
        OfflineAudioContext.prototype.startRendering = function (this: OfflineAudioContext) {
            if (contexts.has(this)) {
                if (!admitted.has(this)) {
                    throw new Error('Fermenter started without admission');
                }
                starts++;
            }
            return nativeStart.call(this);
        };
        async function observe(rendering: Promise<AudioBuffer>): Promise<Held> {
            return Promise.race([
                held.promise,
                rendering.then(() => {
                    throw new Error('Render completed without a Fermenter plan');
                }),
            ]);
        }
        async function refusal(signal?: AbortSignal, fail?: (pending: Held) => void) {
            held = Promise.withResolvers<Held>();
            const rendering = render(signal);
            const pending = await observe(rendering);
            fail?.(pending);
            return rendering.then(
                () => 'produced PCM',
                (error: unknown) => (error instanceof Error ? error.message : String(error))
            );
        }
        try {
            resizeMidiNote(clipId, noteId, undefined, 1.5);
            crdt.settlePendingProjectWritesAndCaptureRevision();
            checkFixture(1.5);
            const longBuffer = await render();
            const long = await measure(longBuffer);
            resizeMidiNote(clipId, noteId, undefined, 2.5);
            crdt.settlePendingProjectWritesAndCaptureRevision();
            checkFixture(2.5);
            const longerBuffer = await render();
            const longer = await measure(longerBuffer);
            const differences = {
                short: firstDifferences(shortBuffer, longBuffer),
                long: firstDifferences(longBuffer, longerBuffer),
            };
            const transparentReceipt = { plans: [...plans], starts, acks };
            resizeMidiNote(clipId, noteId, undefined, 0.18);
            crdt.settlePendingProjectWritesAndCaptureRevision();
            checkFixture(0.18);
            transparent = false;
            starts = 0;
            acks = 0;
            const rendering = render();
            const pending = await observe(rendering);
            pending.simulateInitReady();
            // A task boundary gives an unrelated init-ready message time to settle.
            const tick = new MessageChannel();
            await new Promise<void>((resolve) => {
                tick.port1.onmessage = () => resolve();
                tick.port2.postMessage(null);
            });
            tick.port1.close();
            tick.port2.close();
            const before = { starts, acks };
            pending.release();
            const heldResult = await measure(await rendering);
            const controller = new AbortController();
            const cancelled = await refusal(controller.signal, () => controller.abort());
            const faulted = await refusal(undefined, (plan) => plan.fail());
            const missing = await refusal();
            return {
                short,
                repeat,
                long,
                longer,
                transparentReceipt,
                differences,
                heldResult,
                before,
                starts,
                acks,
                notes: pending.notes,
                cancelled,
                faulted,
                missing,
            };
        } finally {
            window.AudioWorkletNode = NativeNode;
            OfflineAudioContext.prototype.startRendering = nativeStart;
        }
    }, ENTRY);

    expect(result.notes).toEqual([
        { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 12_000, channel: 0 },
        { type: 'noteOff', note: 60, sampleFrame: 16_320, channel: 0 },
    ]);
    expect(errors).toEqual([]);
    expect(result.differences.short).toEqual([16_320, 16_320]);
    expect(result.differences.long).toEqual([48_000, 48_000]);
    expect(result.transparentReceipt.starts).toBe(2);
    expect(result.transparentReceipt.acks).toBe(2);
    expect(result.transparentReceipt.plans).toEqual([
        [
            { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 12_000, channel: 0 },
            { type: 'noteOff', note: 60, sampleFrame: 48_000, channel: 0 },
        ],
        [
            { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 12_000, channel: 0 },
            { type: 'noteOff', note: 60, sampleFrame: 72_000, channel: 0 },
        ],
    ]);
    expect(result.longer.rate).toBe(48_000);
    expect(result.longer.length).toBe(108_000);
    expect(result.longer.channels).toHaveLength(2);
    expect(result.long.rate).toBe(48_000);
    expect(result.long.length).toBe(108_000);
    expect(result.short.rate).toBe(48_000);
    expect(result.short.length).toBe(108_000);
    expect(result.short.channels).toHaveLength(2);
    expect(result.long.channels).toHaveLength(2);
    expect(result.repeat).toEqual(result.short);
    expect(result.heldResult).toEqual(result.short);
    for (let channel = 0; channel < 2; channel++) {
        expect(result.short.channels[channel].onset).toBeGreaterThan(0);
        expect(result.long.channels[channel].middle).toBeGreaterThan(result.short.channels[channel].middle);
        expect(result.long.channels[channel].later).toBeGreaterThan(result.short.channels[channel].later);
        expect(result.longer.channels[channel].tail).toBeGreaterThan(result.long.channels[channel].tail);
    }
    expect(result.before).toEqual({ starts: 0, acks: 0 });
    expect({ starts: result.starts, acks: result.acks }).toEqual({ starts: 1, acks: 1 });
    expect(result.cancelled).toBe('Export cancelled');
    expect(result.faulted).toContain('Fermenter fixture processor failed');
    expect(result.missing).toContain('Fermenter offline note admission init timeout');
});
