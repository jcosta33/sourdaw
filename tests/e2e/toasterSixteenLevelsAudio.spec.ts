import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

type Hit = { peak: number; rms: number; baselinePeak: number };

declare global {
    var toasterLevelTap: { result: Promise<Hit | string>; cleanup: () => void } | undefined;
}

async function captureHit(page: Page, label: string): Promise<Hit> {
    const baseline = await page.evaluate(
        async ({ entryPath }) => {
            const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const tracks = arrangement.trackStore.value?.tracks.filter((track) =>
                track.devices.some((device) => device.type === 'toaster')
            );
            const track = tracks?.[0];
            const device = track?.devices.find((candidate) => candidate.type === 'toaster');
            const node =
                track &&
                audio.getTrackStrip(track.id)?.deviceNodes.find((candidate) => candidate.deviceId === device?.id);
            const output = node?.nodes.find((candidate) => candidate instanceof AudioWorkletNode);
            if (tracks?.length !== 1 || !node?.toasterControls?.ready || !(output instanceof AudioWorkletNode)) {
                throw new Error('Expected one ready Toaster worklet');
            }
            const context = output.context;
            if (!(context instanceof AudioContext) || window.toasterLevelTap) {
                throw new Error('Expected an unoccupied live Toaster audio tap');
            }
            await context.resume();
            const name = `toaster-level-${crypto.randomUUID()}`;
            const url = URL.createObjectURL(
                new Blob(
                    [
                        `
                class LevelTap extends AudioWorkletProcessor {
                    quietFrames = 0;
                    elapsedFrames = 0;
                    frames = 0;
                    peak = 0;
                    energy = 0;
                    baselinePeak = 0;
                    process(inputs) {
                        const samples = inputs[0]?.[0];
                        if (!samples) return true;
                        for (const sample of samples) {
                            this.elapsedFrames++;
                            if (this.elapsedFrames > sampleRate * 15) {
                                this.port.postMessage({ error: 'Toaster tap timed out waiting for silence or a hit' });
                                return false;
                            }
                            if (this.quietFrames < sampleRate * 0.25) {
                                if (Math.abs(sample) >= 0.00001) {
                                    this.quietFrames = 0;
                                    this.baselinePeak = 0;
                                    continue;
                                }
                                this.baselinePeak = Math.max(this.baselinePeak, Math.abs(sample));
                                this.quietFrames++;
                                if (this.quietFrames >= sampleRate * 0.25) {
                                    this.port.postMessage({ ready: true, baselinePeak: this.baselinePeak });
                                }
                                continue;
                            }
                            if (!this.frames && Math.abs(sample) < 0.00001) continue;
                            this.peak = Math.max(this.peak, Math.abs(sample));
                            this.energy += sample * sample;
                            this.frames++;
                            if (this.frames >= Math.ceil(sampleRate * 0.08)) {
                                this.port.postMessage({ peak: this.peak, rms: Math.sqrt(this.energy / this.frames), baselinePeak: this.baselinePeak });
                                return false;
                            }
                        }
                        return true;
                    }
                }
                registerProcessor('${name}', LevelTap);
            `,
                    ],
                    { type: 'application/javascript' }
                )
            );
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const tap = new AudioWorkletNode(context, name, { outputChannelCount: [1] });
            const readiness = new Promise<number | string>((resolve) => {
                tap.port.onmessage = (
                    { data }: MessageEvent<Hit | { ready: true; baselinePeak: number } | { error: string }>
                ) => {
                    if ('ready' in data) {
                        resolve(data.baselinePeak);
                    } else if ('error' in data) {
                        resolve(data.error);
                    }
                };
                tap.onprocessorerror = () => resolve('Toaster tap processor failed');
            });
            const result = new Promise<Hit | string>((resolve) => {
                const onMessage = tap.port.onmessage;
                tap.port.onmessage = (
                    event: MessageEvent<Hit | { ready: true; baselinePeak: number } | { error: string }>
                ) => {
                    onMessage?.call(tap.port, event);
                    if ('error' in event.data) {
                        resolve(event.data.error);
                    } else if (!('ready' in event.data)) {
                        resolve(event.data);
                    }
                };
                const onError = tap.onprocessorerror;
                tap.onprocessorerror = (event) => {
                    onError?.call(tap, event);
                    resolve('Toaster tap processor failed');
                };
            });
            window.toasterLevelTap = {
                result,
                cleanup: () => {
                    output.disconnect(tap);
                    tap.disconnect();
                    tap.port.close();
                    window.toasterLevelTap = undefined;
                },
            };
            // Pad zero is output one. The tap emits silence to the destination.
            output.connect(tap, 1, 0);
            tap.connect(context.destination);
            return readiness;
        },
        { entryPath: ENTRY }
    );

    try {
        if (typeof baseline === 'string') {
            throw new TypeError(baseline);
        }
        expect(baseline).toBeLessThan(0.001);
        await page.getByRole('button', { name: label, exact: true }).click();
        return await page.evaluate(async () => {
            if (!window.toasterLevelTap) {
                throw new Error('Toaster tap is unavailable');
            }
            const result = await window.toasterLevelTap.result;
            if (typeof result === 'string') {
                throw new TypeError(result);
            }
            return result;
        });
    } finally {
        await page.evaluate(() => window.toasterLevelTap?.cleanup());
    }
}

test('Toaster 16 Levels velocity auditions the selected stock drum at distinct levels', async ({ page }, testInfo) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Toaster' });

    await expect
        .poll(() =>
            page.evaluate(async (entryPath) => {
                const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const track = arrangement.trackStore.value?.tracks.find((candidate) =>
                    candidate.devices.some((device) => device.type === 'toaster')
                );
                const device = track?.devices.find((candidate) => candidate.type === 'toaster');
                return Boolean(
                    track &&
                        audio.getTrackStrip(track.id)?.deviceNodes.find((node) => node.deviceId === device?.id)
                            ?.toasterControls?.ready
                );
            }, ENTRY)
        )
        .toBe(true);
    const kick = page.getByRole('button', { name: 'Trigger Kick', exact: true });
    await expect(kick).toHaveAttribute('aria-pressed', 'true');
    const preview = await captureHit(page, 'Trigger Kick');
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await page.getByRole('combobox', { name: '16 Levels target' }).selectOption('velocity');
    const low = await captureHit(page, 'Trigger level 4 (Vel 32) of Kick');
    const high = await captureHit(page, 'Trigger level 16 (Vel 127) of Kick');

    expect(preview.rms).toBeGreaterThan(0.001);
    expect(low.rms).toBeGreaterThan(0.0001);
    expect(high.rms).toBeGreaterThan(low.rms * 1.3);
    expect(preview.rms).toBeGreaterThan(low.rms * 1.3);
    await testInfo.attach('toaster-velocity-audio', {
        body: JSON.stringify({ preview, low, high }),
        contentType: 'application/json',
    });
});
