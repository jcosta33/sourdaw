import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;

async function exportWav(page: Page, path: string): Promise<Float32Array[]> {
    const capture = await installFilePickerCapture(page, path);
    try {
        const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.press(`${modifier}+Shift+E`);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        await dialog.getByRole('radio', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('radio', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('radio', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect').setChecked(false);
        await dialog.getByLabel('Tail seconds').fill('0');
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();
        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await capture.waitForClose();
        await expect(dialog).toBeHidden({ timeout: 10_000 });
    } finally {
        await capture.dispose();
    }

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    let offset = 12;
    let format = 0;
    let channels = 0;
    let rate = 0;
    let bits = 0;
    while (offset + 8 <= bytes.length) {
        const name = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (name === 'fmt ') {
            format = bytes.readUInt16LE(start);
            channels = bytes.readUInt16LE(start + 2);
            rate = bytes.readUInt32LE(start + 4);
            bits = bytes.readUInt16LE(start + 14);
        }
        if (name === 'data') {
            expect({ format, channels, rate, bits }).toEqual({ format: 3, channels: 2, rate: SAMPLE_RATE, bits: 32 });
            expect(size).toBeGreaterThan(0);
            expect(size % 8).toBe(0);
            expect(start + size).toBeLessThanOrEqual(bytes.length);
            const samples = [new Float32Array(size / 8), new Float32Array(size / 8)];
            for (let frame = 0; frame < size / 8; frame++) {
                samples[0][frame] = bytes.readFloatLE(start + frame * 8);
                samples[1][frame] = bytes.readFloatLE(start + frame * 8 + 4);
            }
            return samples;
        }
        offset = start + size + (size % 2);
    }
    throw new Error('Exported WAV has no PCM data');
}

const LIVE_MONITOR = `
class GlutenMonitor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.input = new Float32Array(Math.ceil(sampleRate * 0.55));
        this.output = new Float32Array(this.input.length);
        this.index = -1;
    }
    process(inputs) {
        const input = inputs[0]?.[0];
        const output = inputs[1]?.[0];
        if (!input || !output) return true;
        for (let i = 0; i < input.length; i++) {
            if (this.index < 0 && Math.abs(input[i]) > 0.0001) this.index = 0;
            if (this.index < 0) continue;
            this.input[this.index] = input[i];
            this.output[this.index] = output[i];
            this.index++;
            if (this.index === this.input.length) {
                this.port.postMessage([this.input, this.output], [this.input.buffer, this.output.buffer]);
                return false;
            }
        }
        return true;
    }
}
registerProcessor('gluten-live-monitor', GlutenMonitor);
`;

type LiveCapture = { input: number[]; output: number[]; rate: number };

type LiveCaptureResult = { ok: true; capture: LiveCapture } | { ok: false; message: string };

type GlutenMonitorWindow = Window & {
    glutenLiveCapture?: Promise<LiveCaptureResult>;
    glutenLiveCleanup?: () => void;
    glutenMonitorContext?: AudioContext;
};

async function installLiveMonitor(page: Page, trackId: string, deviceId: string) {
    await page.evaluate(
        async ({ entry, trackId, deviceId, source }) => {
            const monitorWindow = window as GlutenMonitorWindow;
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entry);
            const strip = audio.getTrackStrip(trackId);
            const device = strip?.deviceNodes[0];
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const savedDevice = arrangement.trackStore.value?.tracks.find((track) => track.id === trackId)?.devices[0];
            if (
                !strip ||
                !device ||
                device.deviceId !== deviceId ||
                savedDevice?.id !== deviceId ||
                savedDevice.bypassed
            ) {
                throw new Error('Expected the first active Gluten device on the live probe track');
            }
            const context = device.outputNode.context;
            if (!(context instanceof AudioContext)) {
                throw new TypeError('Expected a live audio context');
            }
            await context.resume();
            if (monitorWindow.glutenMonitorContext !== context) {
                const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
                try {
                    await context.audioWorklet.addModule(url);
                    monitorWindow.glutenMonitorContext = context;
                } finally {
                    URL.revokeObjectURL(url);
                }
            }
            const monitor = new AudioWorkletNode(context, 'gluten-live-monitor', {
                numberOfInputs: 2,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 1,
                channelCountMode: 'explicit',
            });
            const capture = Promise.withResolvers<LiveCaptureResult>();
            const timeout = window.setTimeout(() => {
                capture.resolve({ ok: false, message: 'Gluten live capture timed out' });
            }, 15000);
            monitor.port.onmessage = ({ data }: MessageEvent<[Float32Array, Float32Array]>) => {
                capture.resolve({
                    ok: true,
                    capture: { input: Array.from(data[0]), output: Array.from(data[1]), rate: context.sampleRate },
                });
            };
            monitor.onprocessorerror = () => capture.resolve({ ok: false, message: 'Gluten monitor failed' });
            strip.gainNode.connect(monitor, 0, 0);
            strip.panNode.connect(monitor, 0, 1);
            monitor.connect(context.destination);
            monitorWindow.glutenLiveCapture = capture.promise;
            monitorWindow.glutenLiveCleanup = () => {
                window.clearTimeout(timeout);
                strip.gainNode.disconnect(monitor);
                strip.panNode.disconnect(monitor);
                monitor.disconnect();
                monitor.port.close();
                delete monitorWindow.glutenLiveCapture;
                delete monitorWindow.glutenLiveCleanup;
            };
        },
        { entry: ENTRY, trackId, deviceId, source: LIVE_MONITOR }
    );
}

async function captureLive(page: Page, trackId: string, deviceId: string): Promise<LiveCapture> {
    await installLiveMonitor(page, trackId, deviceId);
    try {
        await page.getByTestId('transport-play').click();
        try {
            return await page.evaluate(async () => {
                const monitorWindow = window as GlutenMonitorWindow;
                if (!monitorWindow.glutenLiveCapture) {
                    throw new Error('Missing live capture');
                }
                const result = await monitorWindow.glutenLiveCapture;
                if (!result.ok) {
                    throw new Error(result.message);
                }
                return result.capture;
            });
        } finally {
            await page.getByTestId('transport-play').click();
        }
    } finally {
        await page.evaluate(() => (window as GlutenMonitorWindow).glutenLiveCleanup?.());
    }
}

test('Gluten dry, parallel and wet WAVs retain the compensated timeline at 10 ms lookahead', async ({
    page,
}, testInfo) => {
    test.setTimeout(1_200_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const { deviceId, trackId } = await page.evaluate(
        async ({ entry, rate }) => {
            const { arrangement, audio, command, crdt, transport }: typeof import('./persistedHydrationEntry') =
                await import(entry);
            const trackId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'Gluten probe', kind: 'audio' },
            });
            const probe = new AudioBuffer({ numberOfChannels: 2, length: rate, sampleRate: rate });
            for (let channel = 0; channel < 2; channel++) {
                const samples = probe.getChannelData(channel);
                for (let frame = rate / 4; frame < (rate * 3) / 4; frame++) {
                    const t = (frame - rate / 4) / rate;
                    const envelope = Math.min(1, t * 100, (0.5 - t) * 100);
                    samples[frame] =
                        0.3 *
                        (t < 0.25 ? 1 : 0.08) *
                        (channel === 0 ? 1 : 0.7) *
                        envelope *
                        (Math.sin(2 * Math.PI * (channel === 0 ? 431 : 617) * t) +
                            0.3 * Math.sin(2 * Math.PI * 997 * t));
                }
            }
            const audioBufferId = audio.cacheAudioBuffer({ buffer: probe });
            await command.executeAppAction({
                type: 'addClip',
                payload: { trackId, name: 'Stereo probe', startBeat: 0, endBeat: 2, type: 'audio', audioBufferId },
            });
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            if (!track) {
                throw new Error('Probe track was not committed');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId, gain: 1, expectedGain: track.gain },
            });
            const masterTrack = arrangement.trackStore.value?.tracks.find((candidate) => candidate.kind === 'master');
            if (!masterTrack) {
                throw new Error('Master track was not committed');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: masterTrack.id, gain: 1, expectedGain: masterTrack.gain },
            });
            await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
            await command.executeAppAction({ type: 'addDevice', payload: { trackId, deviceId, deviceType: 'gluten' } });
            for (const [paramId, value] of Object.entries({
                topology: 0,
                vcaType: 0,
                autoMakeup: 0,
                autoRelease: 0,
                threshold: -30,
                ratio: 4,
                attack: 1,
                release: 25,
                knee: 0,
                makeup: 0,
                lookahead: 0,
                mix: 0,
            })) {
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
                });
            }
            await command.executeAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed: true } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            const appliedTrack = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const appliedMaster = arrangement.trackStore.value?.tracks.find(
                (candidate) => candidate.id === masterTrack.id
            );
            if (
                appliedTrack?.gain !== 1 ||
                appliedTrack.pan !== 0 ||
                appliedMaster?.gain !== 1 ||
                appliedMaster.pan !== 0 ||
                transport.transportStore.value?.masterGain !== 100
            ) {
                throw new Error('Expected unity track and master gain with center pan for the live/export comparison');
            }
            return { deviceId, trackId };
        },
        { entry: ENTRY, rate: SAMPLE_RATE }
    );

    async function setMix(mix: number) {
        await page.evaluate(
            async ({ entry, deviceId, mix }) => {
                const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'mix', value: mix, automationRecordingPolicy: 'suppressed' },
                });
                crdt.settlePendingProjectWritesAndCaptureRevision();
            },
            { entry: ENTRY, deviceId, mix }
        );
    }

    const baseline = await exportWav(page, testInfo.outputPath('bypassed.wav'));
    await page.evaluate(
        async ({ entry, deviceId }) => {
            const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
            await command.executeAppAction({ type: 'bypassDevice', payload: { deviceId, bypassed: false } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
        },
        { entry: ENTRY, deviceId }
    );
    await page.getByTestId('transport-play').click();
    try {
        async function expectLatency(expectedMs: number) {
            await expect
                .poll(
                    () =>
                        page.evaluate(
                            async ({ entry, trackId }) => {
                                const { audio }: typeof import('./persistedHydrationEntry') = await import(entry);
                                return audio.getLatencyReport().tracks.find((track) => track.trackId === trackId)
                                    ?.deviceLatencyMs;
                            },
                            { entry: ENTRY, trackId }
                        ),
                    { timeout: 30_000 }
                )
                .toBeCloseTo(expectedMs, 1);
        }

        await expectLatency(0);
        await page.evaluate(
            async ({ entry, deviceId }) => {
                const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId: 'lookahead', value: 10, automationRecordingPolicy: 'suppressed' },
                });
                crdt.settlePendingProjectWritesAndCaptureRevision();
            },
            { entry: ENTRY, deviceId }
        );
        await expectLatency(10);
    } finally {
        await page.getByTestId('transport-play').click();
    }

    await page.keyboard.press('Home');
    const liveDry = await captureLive(page, trackId, deviceId);
    const dry = await exportWav(page, testInfo.outputPath('dry.wav'));
    await setMix(0.5);
    await page.keyboard.press('Home');
    const liveMixed = await captureLive(page, trackId, deviceId);
    const mixed = await exportWav(page, testInfo.outputPath('mixed.wav'));
    await setMix(1);
    await page.keyboard.press('Home');
    const liveWet = await captureLive(page, trackId, deviceId);
    const wet = await exportWav(page, testInfo.outputPath('wet.wav'));

    expect(liveDry.rate).toBe(SAMPLE_RATE);
    const delayFrames = 480;
    await page.evaluate(
        async ({ entry, deviceId }) => {
            const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId: 'lookahead', value: 0, automationRecordingPolicy: 'suppressed' },
            });
            crdt.settlePendingProjectWritesAndCaptureRevision();
        },
        { entry: ENTRY, deviceId }
    );
    const zeroLook = await exportWav(page, testInfo.outputPath('zero-look.wav'));
    function monoFrame(channels: Float32Array[], frame: number): number {
        return (channels[0][frame] + channels[1][frame]) * 0.5;
    }
    const onset = dry[0].findIndex((_, frame) => Math.abs(monoFrame(dry, frame)) > 0.0001);
    expect(onset).toBeGreaterThanOrEqual(0);
    let transientEnergy = 0;
    let liveError = 0;
    let lookDifference = 0;
    for (let frame = 0; frame < delayFrames; frame++) {
        const exported = monoFrame(wet, onset + frame);
        const control = monoFrame(zeroLook, onset + frame);
        const live = liveWet.output[delayFrames + frame];
        transientEnergy += exported * exported;
        liveError += (exported - live) ** 2;
        lookDifference += (exported - control) ** 2;
    }
    expect(transientEnergy).toBeGreaterThan(0.001);
    expect(Math.sqrt(liveError / transientEnergy)).toBeLessThan(0.12);
    expect(Math.sqrt(lookDifference / transientEnergy)).toBeGreaterThan(0.05);
    expect(liveMixed.rate).toBe(liveDry.rate);
    expect(liveWet.rate).toBe(liveDry.rate);
    let liveEnergy = 0;
    let dryError = 0;
    let mixError = 0;
    let wetEnergyLive = 0;
    let liveHighDry = 0;
    let liveHighWet = 0;
    let liveHighCross = 0;
    let liveHighInput = 0;
    for (let frame = delayFrames; frame < liveDry.input.length; frame++) {
        const input = liveDry.input[frame - delayFrames];
        const drySample = liveDry.output[frame];
        const mixedSample = liveMixed.output[frame];
        const wetSample = liveWet.output[frame];
        liveEnergy += input * input;
        dryError += (drySample - input) ** 2;
        mixError += (mixedSample - (drySample + wetSample) * 0.5) ** 2;
        wetEnergyLive += wetSample * wetSample;
        const elapsed = frame / liveDry.rate;
        if (elapsed > 0.13 && elapsed < 0.2) {
            liveHighDry += drySample * drySample;
            liveHighWet += wetSample * wetSample;
            liveHighCross += input * wetSample;
            liveHighInput += input * input;
        }
    }
    expect(liveEnergy).toBeGreaterThan(1);
    expect(wetEnergyLive).toBeGreaterThan(0.1);
    expect(Math.sqrt(dryError / liveEnergy)).toBeLessThan(0.04);
    expect(Math.sqrt(mixError / liveEnergy)).toBeLessThan(0.04);
    expect(liveHighDry).toBeGreaterThan(0.1);
    expect(liveHighCross / Math.sqrt(liveHighInput * liveHighWet)).toBeGreaterThan(0.98);
    const liveGain = Math.sqrt(liveHighWet / liveHighDry);

    expect(dry[0].length).toBe(baseline[0].length);
    expect(dry[0].length).toBe(wet[0].length);
    expect(mixed[0].length).toBe(wet[0].length);
    const energies: number[] = [];
    for (let channel = 0; channel < 2; channel++) {
        let dryEnergy = 0;
        let wetEnergy = 0;
        let mixedError = 0;
        let highDryEnergy = 0;
        let highWetEnergy = 0;
        let lowDryEnergy = 0;
        let lowWetEnergy = 0;
        let highCross = 0;
        let lowCross = 0;
        let timelineError = 0;
        for (let frame = 0; frame < dry[channel].length; frame++) {
            const d = dry[channel][frame];
            const w = wet[channel][frame];
            const m = mixed[channel][frame];
            dryEnergy += d * d;
            wetEnergy += w * w;
            mixedError += (m - (d + w) * 0.5) ** 2;
            const time = frame / SAMPLE_RATE;
            if (time > 0.38 && time < 0.45) {
                highCross += d * w;
                highDryEnergy += d * d;
                highWetEnergy += w * w;
            }
            if (time > 0.65 && time < 0.7) {
                lowCross += d * w;
                lowDryEnergy += d * d;
                lowWetEnergy += w * w;
            }
            timelineError += (d - baseline[channel][frame]) ** 2;
        }
        expect(dryEnergy).toBeGreaterThan(1);
        expect(wetEnergy).toBeGreaterThan(0.1);
        expect(Math.sqrt(timelineError / dryEnergy)).toBeLessThan(0.04);
        expect(highDryEnergy).toBeGreaterThan(0.1);
        expect(lowDryEnergy).toBeGreaterThan(0.001);
        const exportGain = Math.sqrt(highWetEnergy / highDryEnergy);
        expect(exportGain).toBeLessThan(0.7);
        expect(Math.abs(exportGain - liveGain)).toBeLessThan(0.08);
        expect(Math.sqrt(lowWetEnergy / lowDryEnergy)).toBeGreaterThan(0.85);
        expect(highCross / Math.sqrt(highDryEnergy * highWetEnergy)).toBeGreaterThan(0.98);
        expect(lowCross / Math.sqrt(lowDryEnergy * lowWetEnergy)).toBeGreaterThan(0.98);
        expect(Math.sqrt(mixedError / wetEnergy)).toBeLessThan(0.02);
        energies.push(dryEnergy);
    }
    expect(Math.abs(energies[0] - energies[1])).toBeGreaterThan(0.1);
});
