import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const FRAMES_PER_BEAT = 24_000;
const END_BEAT = 10;
const REFERENCE_LEVELS = [0.125, -0.0625] as const;
const ENGINE_READY_TIMEOUT_MS = 120_000;
const SAMPLE_READY_TIMEOUT_MS = 180_000;
const EXPORT_TIMEOUT_MS = 300_000;
const INTERACTION_HEADROOM_MS = 120_000;
const CLEANUP_HEADROOM_MS = 30_000;

declare global {
    var stoppedLevainWavWitness:
        { playing: boolean; recording: boolean; moved: boolean; unsubscribe: () => void } | undefined;
}

async function prepareFixture(page: Page) {
    const editor = page.getByRole('region', { name: 'Levain editor', exact: true });
    await expect(editor.getByRole('status', { name: 'Engine ready', exact: true })).toBeVisible({
        timeout: ENGINE_READY_TIMEOUT_MS,
    });
    const instruments = page
        .getByRole('dialog', { name: 'Levain', exact: true })
        .getByRole('button', { name: 'Instruments', exact: true });
    await instruments.click();
    const list = page.getByRole('dialog', { name: 'Levain instruments', exact: true });
    const cello = list.getByRole('button', { name: 'Cellos', exact: true });
    await cello.click();
    await expect(cello).toHaveAttribute('aria-pressed', 'true');
    await instruments.click();
    await expect(list).toHaveCount(0);
    await expect(editor.getByRole('status', { name: 'Samples', exact: true })).toHaveText('Samples: Ready', {
        timeout: SAMPLE_READY_TIMEOUT_MS,
    });

    const input = {
        entry: ENTRY,
        sampleRate: SAMPLE_RATE,
        framesPerBeat: FRAMES_PER_BEAT,
        levels: REFERENCE_LEVELS,
        endBeat: END_BEAT,
    };
    const fixture = await page.evaluate(async ({ entry, sampleRate, framesPerBeat, levels, endBeat }) => {
        const { arrangement, audio, command, crdt }: typeof import('./persistedHydrationEntry') = await import(entry);
        const subject = arrangement.trackStore.value?.tracks.find((track) =>
            track.devices.some((device) => device.type === 'levain')
        );
        const device = subject?.devices.find((candidate) => candidate.type === 'levain');
        if (!subject || !device) {
            throw new Error('The panel did not create a Levain track and device');
        }
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
        await command.executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: subject.id, gain: 1, expectedGain: subject.gain },
        });
        const clipId = crypto.randomUUID();
        await command.executeAppAction({
            type: 'addClip',
            payload: { id: clipId, trackId: subject.id, name: 'Sustained cello', startBeat: 0, endBeat, type: 'midi' },
        });
        await command.executeAppAction({
            type: 'addNotes',
            payload: { clipId, notes: [{ pitch: 48, velocity: 100, startBeat: 7, duration: 2 }] },
        });

        const referenceId = crypto.randomUUID();
        await command.executeAppAction({
            type: 'addTrack',
            payload: { id: referenceId, name: 'Signed stereo reference', kind: 'audio' },
        });
        const reference = arrangement.trackStore.value?.tracks.find((track) => track.id === referenceId);
        if (!reference) {
            throw new Error('The reference track was not created');
        }
        await command.executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: referenceId, gain: 1, expectedGain: reference.gain },
        });
        const buffer = new AudioBuffer({ numberOfChannels: 2, length: framesPerBeat * 2, sampleRate });
        for (const channel of [0, 1] as const) {
            buffer.getChannelData(channel).fill(levels[channel], 0, framesPerBeat);
            buffer.getChannelData(channel).fill(-levels[channel], framesPerBeat);
        }
        const audioBufferId = audio.cacheAudioBuffer({ buffer });
        await command.executeAppAction({
            type: 'addClip',
            payload: {
                trackId: referenceId,
                name: 'Signed reference windows',
                startBeat: 2,
                endBeat: 4,
                type: 'audio',
                audioBufferId,
            },
        });
        crdt.settlePendingProjectWritesAndCaptureRevision();
        return { subjectId: subject.id, deviceId: device.id, clipId, referenceId };
    }, input);

    await expect(editor.getByRole('slider', { name: 'Master', exact: true })).toHaveAttribute('aria-valuenow', '0.8');
    return fixture;
}

async function readFixture(page: Page, fixture: Awaited<ReturnType<typeof prepareFixture>>) {
    const input = { entry: ENTRY, fixture };
    return page.evaluate(async ({ entry, fixture }) => {
        const { arrangement, midi }: typeof import('./persistedHydrationEntry') = await import(entry);
        const subject = arrangement.trackStore.value?.tracks.find((track) => track.id === fixture.subjectId);
        const reference = arrangement.trackStore.value?.tracks.find((track) => track.id === fixture.referenceId);
        const device = subject?.devices.find((candidate) => candidate.id === fixture.deviceId);
        if (!subject || !reference || !device) {
            throw new Error('The original subject or reference identity was lost');
        }
        return {
            masterGain: device.parameterValues.masterGain,
            identity: {
                subject: {
                    ...subject,
                    devices: subject.devices.map((item) => ({
                        ...item,
                        parameterValues: Object.fromEntries(
                            Object.entries(item.parameterValues).filter(([key]) => key !== 'masterGain')
                        ),
                    })),
                },
                reference,
                notes: midi.midiStore.value?.notesByClipId[fixture.clipId],
            },
            deviceState: device.deviceState,
        };
    }, input);
}

async function installStoppedWitness(page: Page): Promise<void> {
    await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const initial = transport.transportStore.value;
        if (
            !initial ||
            initial.isPlaying ||
            initial.isRecording ||
            initial.playheadPosition !== 0 ||
            initial.tempo !== 120
        ) {
            throw new Error('Expected a stopped 120 BPM fixture at beat zero');
        }
        const witness: NonNullable<typeof globalThis.stoppedLevainWavWitness> = {
            playing: false,
            recording: false,
            moved: false,
            unsubscribe: () => undefined,
        };
        witness.unsubscribe = transport.transportStore.subscribe((state) => {
            if (!state || state.playheadPosition !== 0) {
                witness.moved = true;
            }
            if (state?.isPlaying) {
                witness.playing = true;
            }
            if (state?.isRecording) {
                witness.recording = true;
            }
        });
        globalThis.stoppedLevainWavWitness = witness;
    }, ENTRY);
}

async function expectStopped(page: Page): Promise<void> {
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
    const observed = await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const witness = globalThis.stoppedLevainWavWitness;
        if (!witness) {
            throw new Error('The stopped transport witness is missing');
        }
        return {
            playing: witness.playing,
            recording: witness.recording,
            moved: witness.moved,
            currentPlaying: transport.transportStore.value?.isPlaying,
            currentRecording: transport.transportStore.value?.isRecording,
            position: transport.transportStore.value?.playheadPosition,
        };
    }, ENTRY);
    expect(observed).toEqual({
        playing: false,
        recording: false,
        moved: false,
        currentPlaying: false,
        currentRecording: false,
        position: 0,
    });
}

async function exportWav(page: Page, path: string) {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
        for (const format of ['mp3', 'flac', 'ogg', 'opus']) {
            await expect(dialog.getByTestId(`export-format-${format}`)).not.toBeChecked();
        }
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('radio', { name: 'Stereo', exact: true }).check();
        for (const name of ['48.0k', '32-bit', 'As mixed', 'Off']) {
            await dialog.getByRole('radio', { name, exact: true }).click();
        }
        await dialog.getByLabel('Auto-detect', { exact: true }).uncheck();
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');

        let settled = false;
        const closed = capture.waitForClose().then(
            () => {
                settled = true;
                return { status: 'closed' } as const;
            },
            (error: unknown) => {
                settled = true;
                return { status: 'failed', error } as const;
            }
        );
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        capture.assertHealthy();
        const failed = dialog.getByText(/Export failed/);
        await expect.poll(async () => settled || (await failed.isVisible()), { timeout: EXPORT_TIMEOUT_MS }).toBe(true);
        capture.assertHealthy();
        if (await failed.isVisible()) {
            throw new Error(await failed.innerText());
        }
        const outcome = await closed;
        if (outcome.status === 'failed') {
            throw outcome.error;
        }
        expect(await capture.pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(44);
        await expect(dialog).toBeHidden({ timeout: 10_000 });
    } finally {
        await capture.dispose();
    }

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.readUInt16LE(20)).toBe(3);
    expect(bytes.readUInt16LE(34)).toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(END_BEAT * FRAMES_PER_BEAT);
    expect(wav.channels).toHaveLength(2);
    for (const channel of wav.channels) {
        expect(channel.every(Number.isFinite)).toBe(true);
    }
    return wav;
}

function subjectRms(samples: Float32Array): number {
    const start = Math.round(7.5 * FRAMES_PER_BEAT);
    const end = Math.round(8.5 * FRAMES_PER_BEAT);
    let energy = 0;
    for (let frame = start; frame < end; frame++) {
        energy += samples[frame] ** 2;
    }
    return Math.sqrt(energy / (end - start));
}

test('stopped Levain Master mutes and restores cello in delivered WAV while its reference stays unchanged', async ({
    page,
}, info) => {
    test.setTimeout(
        ENGINE_READY_TIMEOUT_MS +
            SAMPLE_READY_TIMEOUT_MS +
            3 * EXPORT_TIMEOUT_MS +
            INTERACTION_HEADROOM_MS +
            CLEANUP_HEADROOM_MS
    );
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Levain' });
    const fixture = await prepareFixture(page);
    const initial = await readFixture(page, fixture);
    expect(initial.masterGain).toBe(0.8);
    expect(initial.deviceState?.data).toMatchObject({ instrumentId: 'cello', currentArticulation: 'sustain' });
    expect(initial.identity.notes).toMatchObject([{ pitch: 48, velocity: 100, startBeat: 7, duration: 2 }]);
    await installStoppedWitness(page);

    try {
        const active = await exportWav(page, info.outputPath('active.wav'));
        await expectStopped(page);
        const master = page
            .getByRole('region', { name: 'Levain editor', exact: true })
            .getByRole('slider', { name: 'Master', exact: true });
        await master.press('Home');
        await expect(master).toHaveAttribute('aria-valuenow', '0');
        await expect.poll(async () => (await readFixture(page, fixture)).masterGain).toBe(0);
        expect((await readFixture(page, fixture)).identity).toEqual(initial.identity);
        const muted = await exportWav(page, info.outputPath('muted.wav'));
        await expectStopped(page);

        await master.dblclick();
        await expect(master).toHaveAttribute('aria-valuenow', '0.8');
        await expect.poll(async () => (await readFixture(page, fixture)).masterGain).toBe(0.8);
        expect((await readFixture(page, fixture)).identity).toEqual(initial.identity);
        const restored = await exportWav(page, info.outputPath('restored.wav'));
        await expectStopped(page);

        const levels = [active, muted, restored].map((wav) => wav.channels.map(subjectRms));
        await info.attach('stopped-levain-master-pcm', {
            contentType: 'application/json',
            body: JSON.stringify({ fixture, sampleRate: SAMPLE_RATE, subjectBeats: [7.5, 8.5], levels }),
        });
        for (const channel of [0, 1] as const) {
            expect(levels[0][channel], 'active cello energy').toBeGreaterThan(0.0001);
            expect(levels[1][channel], 'muted cello energy').toBeLessThan(0.000001);
            expect(levels[2][channel], 'restored cello energy').toBeGreaterThan(0.0001);
            expect(Math.abs(levels[2][channel] / levels[0][channel] - 1), 'restored cello level').toBeLessThan(0.001);
            for (const [beat, sign] of [
                [2.5, 1],
                [3.5, -1],
            ]) {
                const center = Math.round(beat * FRAMES_PER_BEAT);
                for (let frame = center - 64; frame < center + 64; frame++) {
                    const reference = active.channels[channel][frame];
                    expect(reference).toBeCloseTo(sign * REFERENCE_LEVELS[channel], 5);
                    expect(muted.channels[channel][frame]).toBeCloseTo(reference, 6);
                    expect(restored.channels[channel][frame]).toBeCloseTo(reference, 6);
                }
            }

            let maximumDifference = 0;
            for (let frame = Math.round(7.5 * FRAMES_PER_BEAT); frame < Math.round(8.5 * FRAMES_PER_BEAT); frame++) {
                maximumDifference = Math.max(
                    maximumDifference,
                    Math.abs(active.channels[channel][frame] - restored.channels[channel][frame])
                );
            }
            expect(maximumDifference, 'signed cello PCM restoration').toBeLessThan(0.00001);
        }
        expect((await readFixture(page, fixture)).identity).toEqual(initial.identity);
    } finally {
        try {
            await expectStopped(page);
        } finally {
            await page.evaluate(() => {
                globalThis.stoppedLevainWavWitness?.unsubscribe();
                globalThis.stoppedLevainWavWitness = undefined;
            });
        }
    }
});
