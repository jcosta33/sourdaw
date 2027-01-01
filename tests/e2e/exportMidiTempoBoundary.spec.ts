import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, type WavData } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const EXPECTED_FRAMES = 144_000;
const EXPORT_TIMEOUT_MS = 300_000;
const DIALOG_CLOSE_TIMEOUT_MS = 15_000;
const ATTACK_THRESHOLD = 1e-4;
const ATTACK_ALLOWANCE_FRAMES = 480;
const ACTIVE_RMS_MIN = 0.005;
const SILENCE_PEAK_MAX = 1e-6;
const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

const SYNTH_PARAMETERS = {
    waveform: 0,
    attack: 0.01,
    decay: 0.01,
    sustain: 1,
    release: 0.01,
    gain: 0.15,
    osc2Mix: 0,
    subOscLevel: 0,
    noiseLevel: 0,
    vibratoDepth: 0,
    filterEnvAmount: 0,
} as const;

const NOTE_ISLANDS = [
    { startBeat: 1.75, start: 42_000, end: 45_000 },
    { startBeat: 2.25, start: 60_000, end: 66_000 },
    { startBeat: 3, start: 96_000, end: 102_000 },
] as const;

const SILENCE_WINDOWS = [
    { label: 'pre-note-1', start: 0, end: 42_000 },
    { label: 'between-note-1-and-2', start: 47_048, end: 60_000 },
    { label: 'between-note-2-and-3', start: 68_048, end: 96_000 },
    { label: 'post-note-3', start: 104_048, end: 144_000 },
    { label: 'flat-120-bpm-note-2', start: 54_000, end: 56_000 },
    { label: 'flat-120-bpm-note-3', start: 72_000, end: 74_000 },
] as const;

type NoteIslandSpec = (typeof NOTE_ISLANDS)[number];
type SilenceWindowSpec = (typeof SILENCE_WINDOWS)[number];

async function createTempoBoundaryFixture(page: Page) {
    const fixture = await page.evaluate(
        async ({ entryUrl, parameters }) => {
            const { arrangement, command, crdt, midi, transport }: typeof import('./persistedHydrationEntry') =
                await import(entryUrl);
            const trackId = 'track-midi-tempo-boundary';
            const deviceId = 'device-synth-tempo-boundary';
            const clipId = 'clip-midi-tempo-boundary';

            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addTrack',
                payload: {
                    id: trackId,
                    name: 'Tempo boundary sine',
                    kind: 'midi',
                    initialDeviceId: deviceId,
                },
            });
            for (const [paramId, value] of Object.entries(parameters)) {
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: {
                        deviceId,
                        paramId,
                        value,
                        automationRecordingPolicy: 'suppressed',
                    },
                });
            }
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    id: clipId,
                    trackId,
                    name: 'Three boundary notes',
                    type: 'midi',
                    startBeat: 0,
                    endBeat: 4,
                },
            });
            await command.executeAppAction({
                type: 'addNotes',
                payload: {
                    clipId,
                    notes: [1.75, 2.25, 3].map((startBeat) => ({
                        pitch: 69,
                        startBeat,
                        duration: 0.125,
                        velocity: 100,
                    })),
                },
            });
            await command.executeAppAction({
                type: 'editTempoMap',
                payload: {
                    edit: { type: 'add', beat: 2, tempo: 60, curve: 'instant' },
                },
            });
            crdt.settlePendingProjectWritesAndCaptureRevision();

            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const device = track?.devices.find((candidate) => candidate.id === deviceId);
            const clip = track?.clips.find((candidate) => candidate.id === clipId);
            const notes = midi.midiStore.value?.notesByClipId[clipId] ?? [];
            const changes = (transport.tempoMapStore.value?.changes ?? []).map(({ beat, tempo, curve }) => ({
                beat,
                tempo,
                curve,
            }));

            return {
                tempo: transport.transportStore.value?.tempo,
                changes,
                clip: clip ? { startBeat: clip.startBeat, endBeat: clip.endBeat, type: clip.type } : null,
                parameters: device?.parameterValues ?? null,
                notes: notes.map(({ pitch, startBeat, duration, velocity }) => ({
                    pitch,
                    startBeat,
                    duration,
                    velocity,
                })),
            };
        },
        { entryUrl: ENTRY, parameters: SYNTH_PARAMETERS }
    );

    expect(fixture.tempo).toBe(120);
    expect(fixture.changes).toEqual([
        { beat: 0, tempo: 120, curve: 'instant' },
        { beat: 2, tempo: 60, curve: 'instant' },
    ]);
    expect(fixture.clip).toEqual({ startBeat: 0, endBeat: 4, type: 'midi' });
    expect(fixture.parameters).toMatchObject(SYNTH_PARAMETERS);
    expect(fixture.notes).toEqual(
        [1.75, 2.25, 3].map((startBeat) => ({
            pitch: 69,
            startBeat,
            duration: 0.125,
            velocity: 100,
        }))
    );

    return fixture;
}

async function exportBoundaryWav(page: Page, path: string): Promise<Buffer> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();

        const dialog = page.getByRole('dialog', { name: 'Export audio', exact: true });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
        for (const format of ['mp3', 'flac', 'ogg', 'opus']) {
            await expect(dialog.getByTestId(`export-format-${format}`)).not.toBeChecked();
        }

        const wholeProject = dialog.getByRole('radio', { name: 'Whole project', exact: true });
        await wholeProject.check();
        await expect(wholeProject).toBeChecked();

        const stereo = dialog.getByRole('radio', { name: 'Stereo', exact: true });
        await stereo.check();
        await expect(stereo).toBeChecked();

        for (const name of ['48.0k', '32-bit', 'As mixed', 'Off']) {
            await dialog.getByRole('radio', { name, exact: true }).click();
        }

        await dialog.getByLabel('Auto-detect', { exact: true }).uncheck();
        const tailSeconds = dialog.getByLabel('Tail seconds', { exact: true });
        await tailSeconds.fill('0');
        await expect(tailSeconds).toHaveValue('0');

        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        const complete = dialog.getByText('Export complete.', { exact: true });
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), {
                timeout: EXPORT_TIMEOUT_MS,
            })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();

        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT_MS });
    } finally {
        await capture.dispose();
    }

    return readFile(path);
}

function measureIsland(wav: WavData, island: NoteIslandSpec) {
    const activeStart = island.start + ATTACK_ALLOWANCE_FRAMES;
    return wav.channels.map((samples, channel) => {
        let firstCrossing: number | null = null;
        let peak = 0;
        for (let frame = island.start; frame < island.end; frame += 1) {
            const amplitude = Math.abs(samples[frame]);
            peak = Math.max(peak, amplitude);
            if (firstCrossing === null && amplitude > ATTACK_THRESHOLD) {
                firstCrossing = frame;
            }
        }

        let sumSquares = 0;
        for (let frame = activeStart; frame < island.end; frame += 1) {
            const sample = samples[frame];
            sumSquares += sample * sample;
        }

        return {
            channel,
            startBeat: island.startBeat,
            start: island.start,
            end: island.end,
            firstCrossing,
            activeRms: Math.sqrt(sumSquares / (island.end - activeStart)),
            peak,
        };
    });
}

function measureSilenceWindow(wav: WavData, silenceWindow: SilenceWindowSpec) {
    return wav.channels.map((samples, channel) => {
        let peak = 0;
        for (let frame = silenceWindow.start; frame < silenceWindow.end; frame += 1) {
            peak = Math.max(peak, Math.abs(samples[frame]));
        }
        return {
            channel,
            label: silenceWindow.label,
            start: silenceWindow.start,
            end: silenceWindow.end,
            peak,
        };
    });
}

test('WAV export places MIDI notes across an instant tempo-map step at exact integrated frame boundaries', async ({
    page,
}, testInfo) => {
    test.setTimeout(420_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const fixture = await createTempoBoundaryFixture(page);

    const bytes = await exportBoundaryWav(page, testInfo.outputPath('midi-tempo-boundary.wav'));
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20)).toBe(3);
    expect(bytes.readUInt16LE(34)).toBe(32);

    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.channels).toHaveLength(2);
    expect(wav.length).toBe(EXPECTED_FRAMES);
    expect(wav.channels.every((samples) => samples.every(Number.isFinite))).toBe(true);

    const islands = NOTE_ISLANDS.flatMap((island) => measureIsland(wav, island));
    const silenceWindows = SILENCE_WINDOWS.flatMap((silenceWindow) => measureSilenceWindow(wav, silenceWindow));

    await testInfo.attach('midi-tempo-boundary-pcm', {
        contentType: 'application/json',
        body: JSON.stringify({
            fixture,
            sampleRate: wav.sampleRate,
            channels: wav.channels.length,
            frames: wav.length,
            islands,
            silenceWindows,
        }),
    });

    for (const island of islands) {
        expect(island.firstCrossing, `channel ${island.channel}, beat ${island.startBeat} onset`).not.toBeNull();
        expect(
            island.firstCrossing ?? Number.POSITIVE_INFINITY,
            `channel ${island.channel}, beat ${island.startBeat} onset frame`
        ).toBeLessThanOrEqual(island.start + ATTACK_ALLOWANCE_FRAMES);
        expect(island.activeRms, `channel ${island.channel}, beat ${island.startBeat} active RMS`).toBeGreaterThan(
            ACTIVE_RMS_MIN
        );
        expect(island.peak, `channel ${island.channel}, beat ${island.startBeat} peak`).toBeLessThanOrEqual(1);
    }

    for (const silenceWindow of silenceWindows) {
        expect(
            silenceWindow.peak,
            `channel ${silenceWindow.channel}, ${silenceWindow.label} silence [${silenceWindow.start}, ${silenceWindow.end})`
        ).toBeLessThan(SILENCE_PEAK_MAX);
    }
});
