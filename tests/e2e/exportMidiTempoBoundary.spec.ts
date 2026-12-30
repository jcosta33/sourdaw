import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const ATTACK_THRESHOLD = 1e-4;
// The velocity-scaled 10 ms attack plus one 440 Hz cycle fits within 480 frames at 48 kHz.
const ATTACK_ALLOWANCE_FRAMES = 480;
const ISLANDS = [
    { start: 42_000, end: 45_000 },
    { start: 60_000, end: 66_000 },
    { start: 96_000, end: 102_000 },
];

async function createTempoBoundaryFixture(page: Page): Promise<void> {
    const fixture = await page.evaluate(async (entry) => {
        const { command, arrangement, midi, transport, crdt }: typeof import('./persistedHydrationEntry') =
            await import(entry);
        const trackId = crypto.randomUUID();
        const deviceId = crypto.randomUUID();
        const clipId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await command.executeAppAction({
            type: 'addTrack',
            payload: { id: trackId, name: 'Tempo boundary sine', kind: 'midi', initialDeviceId: deviceId },
        });

        const parameters = {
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
        };
        for (const [paramId, value] of Object.entries(parameters)) {
            await command.executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
            });
        }
        await command.executeAppAction({
            type: 'addClip',
            payload: { id: clipId, trackId, name: 'Three boundary notes', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const notes = [1.75, 2.25, 3].map((startBeat) => ({ pitch: 69, startBeat, duration: 0.125, velocity: 100 }));
        await command.executeAppAction({ type: 'addNotes', payload: { clipId, notes } });
        await command.executeAppAction({
            type: 'editTempoMap',
            payload: { edit: { type: 'add', beat: 2, tempo: 60, curve: 'instant' } },
        });
        crdt.settlePendingProjectWritesAndCaptureRevision();

        const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        const clip = track?.clips.find((candidate) => candidate.id === clipId);
        const device = track?.devices.find((candidate) => candidate.id === deviceId);
        return {
            tempo: transport.transportStore.value?.tempo,
            changes: transport.tempoMapStore.value?.changes.map(({ beat, tempo, curve }) => ({ beat, tempo, curve })),
            clip: clip ? { startBeat: clip.startBeat, endBeat: clip.endBeat, type: clip.type } : undefined,
            parameters: device?.parameterValues,
            notes: midi.midiStore.value?.notesByClipId[clipId]?.map(({ pitch, startBeat, duration, velocity }) => ({
                pitch,
                startBeat,
                duration,
                velocity,
            })),
        };
    }, ENTRY);
    expect(fixture.tempo).toBe(120);
    expect(fixture.changes).toEqual([{ beat: 2, tempo: 60, curve: 'instant' }]);
    expect(fixture.clip).toEqual({ startBeat: 0, endBeat: 4, type: 'midi' });
    expect(fixture.parameters).toMatchObject({ waveform: 0, attack: 0.01, sustain: 1, release: 0.01, gain: 0.15 });
    expect(fixture.notes).toEqual(
        [1.75, 2.25, 3].map((startBeat) => ({ pitch: 69, startBeat, duration: 0.125, velocity: 100 }))
    );
}

async function exportBoundaryWav(page: Page, path: string): Promise<Buffer> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        for (const name of [/MP3/i, /FLAC/i, /Ogg Vorbis/i, /Opus/i]) {
            await expect(dialog.getByRole('checkbox', { name })).toHaveAttribute('aria-checked', 'false');
        }
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();

        await expect(dialog.getByText('Export complete.', { exact: true })).toBeVisible({ timeout: 300_000 });
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await expect(dialog).toBeHidden({ timeout: 15_000 });
    } finally {
        await capture.dispose();
    }
    return readFile(path);
}

function peak(samples: Float32Array, start: number, end: number): number {
    let result = 0;
    for (let frame = start; frame < end; frame++) {
        result = Math.max(result, Math.abs(samples[frame]));
    }
    return result;
}

function rms(samples: Float32Array, start: number, end: number): number {
    let energy = 0;
    for (let frame = start; frame < end; frame++) {
        energy += samples[frame] * samples[frame];
    }
    return Math.sqrt(energy / (end - start));
}

test('whole-project MIDI WAV places note islands across an instant tempo-map boundary', async ({ page }, testInfo) => {
    test.setTimeout(420_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await createTempoBoundaryFixture(page);
    const bytes = await exportBoundaryWav(page, testInfo.outputPath('midi-tempo-boundary.wav'));
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20), 'IEEE float WAV encoding').toBe(3);
    expect(bytes.readUInt16LE(34), 'WAV bits per sample').toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(48_000);
    expect(wav.channels).toHaveLength(2);
    // Two beats at 120 BPM and two at 60 BPM occupy exactly three seconds.
    expect(wav.length).toBe(144_000);
    expect(wav.channels.every((channel) => channel.every(Number.isFinite))).toBe(true);

    const silenceWindows = [
        [0, 42_000],
        [47_048, 60_000],
        [68_048, 96_000],
        [104_048, 144_000],
    ];
    const measurements = wav.channels.map((samples) => ({
        islands: ISLANDS.map(({ start, end }) => {
            const offset = samples
                .subarray(start, start + ATTACK_ALLOWANCE_FRAMES + 1)
                .findIndex((sample) => Math.abs(sample) > ATTACK_THRESHOLD);
            return {
                start,
                firstCrossing: offset < 0 ? null : start + offset,
                activeRms: rms(samples, start + ATTACK_ALLOWANCE_FRAMES, end),
            };
        }),
        silence: silenceWindows.map(([start, end]) => ({ start, end, peak: peak(samples, start, end) })),
        flatTempoPositions: [54_000, 72_000].map((start) => ({
            start,
            peak: peak(samples, start, start + 2_000),
        })),
    }));
    await testInfo.attach('midi-tempo-boundary-pcm', {
        contentType: 'application/json',
        body: JSON.stringify({ frames: wav.length, sampleRate: wav.sampleRate, measurements }, null, 2),
    });
    for (const [channel, measured] of measurements.entries()) {
        for (const island of measured.islands) {
            const label = `channel ${channel}, note at frame ${island.start}`;
            expect(island.firstCrossing, `${label}: attack threshold crossing`).not.toBeNull();
            expect(island.firstCrossing, `${label}: attack deadline`).toBeLessThanOrEqual(
                island.start + ATTACK_ALLOWANCE_FRAMES
            );
            expect(island.activeRms, `${label}: active window RMS`).toBeGreaterThan(0.005);
        }
        for (const window of [...measured.silence, ...measured.flatTempoPositions]) {
            expect(window.peak, `channel ${channel}, silence from frame ${window.start}`).toBeLessThan(1e-6);
        }
    }
});
