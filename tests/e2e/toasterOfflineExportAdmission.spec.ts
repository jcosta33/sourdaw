import { env } from 'node:process';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

test('real mixdown waits for the Toaster note plan and refuses unadmitted audio', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Toaster' });
    await page.getByRole('button', { name: 'Kits', exact: true }).click();
    const load = page.getByRole('button', { name: 'Load kit Minimal Rye', exact: true });
    await load.click();
    await expect(load).toHaveAttribute('aria-pressed', 'true');

    const result = await page.evaluate(async (url) => {
        const { arrangement, audio, command, crdt }: typeof import('./persistedHydrationEntry') = await import(url);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        const host = tracks.find((track) => track.devices.some((device) => device.type === 'toaster'));
        if (!host) {
            throw new Error('The project did not retain the Toaster instrument');
        }
        const pads = tracks.filter((track) => track.parentId === host.id && track.outputId === host.id);
        if (pads.length !== 16) {
            throw new Error('Toaster did not create its routed pad tracks');
        }
        const pad = pads[5];
        const clipId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addClip',
            payload: { id: clipId, trackId: pad.id, name: 'One Toaster hit', startBeat: 0, endBeat: 4, type: 'midi' },
        });
        await command.executeAppAction({
            type: 'addNotes',
            payload: { clipId, notes: [{ pitch: 60, velocity: 100, startBeat: 0.5, duration: 0.125 }] },
        });
        crdt.settlePendingProjectWritesAndCaptureRevision();

        const NativeWorkletNode = AudioWorkletNode;
        const nativeStart = OfflineAudioContext.prototype.startRendering;
        const toasterContexts = new WeakSet<OfflineAudioContext>();
        const admittedContexts = new WeakSet<OfflineAudioContext>();
        let starts = 0;
        let acks = 0;
        type HeldPlan = {
            release: () => void;
            simulateInitReady: () => void;
            simulateFault: () => void;
            notes: unknown;
        };
        let held = Promise.withResolvers<HeldPlan>();

        window.AudioWorkletNode = class extends NativeWorkletNode {
            constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                super(context, name, options);
                if (!(context instanceof OfflineAudioContext) || name !== 'toaster-processor') {
                    return;
                }
                toasterContexts.add(context);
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
                        message.type === 'admit-offline-toaster-notes' &&
                        'notes' in message
                    ) {
                        held.resolve({
                            release: forward,
                            simulateInitReady: () =>
                                port.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } })),
                            simulateFault: () =>
                                port.dispatchEvent(
                                    new MessageEvent('message', {
                                        data: { type: 'error', message: 'Toaster fixture processor failed' },
                                    })
                                ),
                            notes: message.notes,
                        });
                        return;
                    }
                    forward();
                };
                port.addEventListener('message', ({ data }: MessageEvent<{ type: string }>) => {
                    if (data.type === 'offline-toaster-notes-admitted') {
                        admittedContexts.add(context);
                        acks++;
                    }
                });
            }
        };
        OfflineAudioContext.prototype.startRendering = function (this: OfflineAudioContext) {
            if (toasterContexts.has(this)) {
                if (!admittedContexts.has(this)) {
                    throw new Error('Toaster render started without a worklet admission receipt');
                }
                starts++;
            }
            return nativeStart.call(this);
        };

        function begin(abortSignal?: AbortSignal) {
            return audio.renderOffline({ durationBeats: 4, sampleRate: 48_000, tailSeconds: 1, abortSignal });
        }

        async function observeHeld(render: Promise<AudioBuffer>): Promise<HeldPlan> {
            return Promise.race([
                held.promise,
                render.then(() => {
                    throw new Error('Mixdown completed without posting a Toaster plan');
                }),
            ]);
        }

        async function refusal({
            abortSignal,
            fail,
        }: {
            abortSignal?: AbortSignal;
            fail?: (pending: HeldPlan) => void;
        }): Promise<string> {
            held = Promise.withResolvers<HeldPlan>();
            const render = begin(abortSignal);
            const pending = await observeHeld(render);
            fail?.(pending);
            return render.then(
                () => 'produced PCM',
                (error: unknown) => (error instanceof Error ? error.message : String(error))
            );
        }

        try {
            const render = begin();
            const pending = await observeHeld(render);
            pending.simulateInitReady();
            // A separate main-thread task lets any continuation from the fake init message run.
            const tick = new MessageChannel();
            await new Promise<void>((resolve) => {
                tick.port1.onmessage = () => resolve();
                tick.port2.postMessage(null);
            });
            tick.port1.close();
            tick.port2.close();
            const receiptBeforeRelease = { acks, starts };
            pending.release();
            const buffer = await render;
            const direct = Array.from({ length: buffer.numberOfChannels }, (_, channel) => {
                const samples = buffer.getChannelData(channel);
                const peak = samples.reduce((value, sample) => Math.max(value, Math.abs(sample)), 0);
                return { peak, firstFrame: samples.findIndex((sample) => Math.abs(sample) > peak * 1e-5) };
            });

            const controller = new AbortController();
            const cancelResult = await refusal({ abortSignal: controller.signal, fail: () => controller.abort() });
            const faultResult = await refusal({ fail: ({ simulateFault }) => simulateFault() });
            const missingResult = await refusal({});

            return {
                receiptBeforeRelease,
                acks,
                starts,
                direct,
                notes: pending.notes,
                cancelResult,
                faultResult,
                missingResult,
            };
        } finally {
            window.AudioWorkletNode = NativeWorkletNode;
            OfflineAudioContext.prototype.startRendering = nativeStart;
        }
    }, ENTRY);

    // Offline clip playback treats this drum pad as a one-shot.
    expect(result.notes).toEqual([{ type: 'noteOn', pad: 5, note: 60, velocity: 100, sampleFrame: 12_000 }]);
    expect(result.receiptBeforeRelease).toEqual({ acks: 0, starts: 0 });
    expect({ acks: result.acks, starts: result.starts }).toEqual({ acks: 1, starts: 1 });
    expect(result.direct).toHaveLength(2);
    for (const { peak, firstFrame } of result.direct) {
        expect(peak).toBeGreaterThan(0.0001);
        expect(firstFrame).toBe(11_904);
    }
    expect(result.cancelResult).toBe('Export cancelled');
    expect(result.faultResult).toContain('Toaster fixture processor failed');
    expect(result.missingResult).toContain('Toaster offline note admission init timeout');
});
