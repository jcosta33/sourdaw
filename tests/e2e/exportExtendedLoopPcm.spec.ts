import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, writeWav, type WavData } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const SOURCE_FRAMES = 96_000;
const EXPORT_FRAMES = 384_000;
const CLIP_END_FRAME = 336_000;
const EXPORT_TIMEOUT = 180_000;
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const LEVELS = [
    [0.125, -0.0625],
    [-0.1875, 0.09375],
    [0.25, -0.125],
    [-0.0625, 0.1875],
] as const;

function sourceWav(): Buffer {
    const channels = [new Float32Array(SOURCE_FRAMES), new Float32Array(SOURCE_FRAMES)];
    for (const channel of [0, 1] as const) {
        for (let frame = 0; frame < SOURCE_FRAMES; frame += 1) {
            const level = LEVELS[Math.floor(frame / 24_000)][channel];
            const period = channel === 0 ? 113 : 157;
            channels[channel][frame] = level + Math.sin((2 * Math.PI * frame) / period) / 64;
        }
    }
    return Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'pcm16' }));
}

async function palette(page: Page, label: string): Promise<void> {
    await page.keyboard.press(`${MODIFIER}+k`);
    const input = page.getByTestId('command-palette-input');
    await expect(input).toBeVisible();
    await input.fill(label);
    const option = page.getByRole('option').filter({ has: page.getByText(label, { exact: true }) });
    await expect(option).toBeVisible();
    await option.click();
    await expect(input).toHaveCount(0);
}

async function importSource(page: Page): Promise<void> {
    await palette(page, 'Add Audio Track');
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: 'extended-loop.wav', mimeType: 'audio/wav', buffer: sourceWav() });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'extended-loop, Audio 1, audio clip, start beat 0, end beat 4',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function readClip(page: Page) {
    return page.evaluate(async (url) => {
        const { arrangement, transport }: typeof import('./persistedHydrationEntry') = await import(url);
        const tracks = arrangement.trackStore.value?.tracks.filter((track) => track.kind === 'audio');
        if (tracks?.length !== 1 || tracks[0].clips.length !== 1) {
            throw new Error('The imported single-track audio fixture is absent');
        }
        const clip = tracks[0].clips[0];
        return {
            id: clip.id,
            type: clip.type,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            loopEnabled: clip.loopEnabled,
            loopLength: clip.loopLength,
            hasLoopLength: Object.hasOwn(clip, 'loopLength'),
            tempo: transport.transportStore.value?.tempo,
        };
    }, ENTRY);
}

async function timelinePoint(page: Page, beat: number) {
    const track = page.getByRole('grid', { name: 'Track list', exact: true });
    const header = await track.getByRole('button', { name: 'Mute Audio 1', exact: true }).boundingBox();
    const canvas = await page.getByLabel('Timeline editor surface').boundingBox();
    const view = await page.evaluate(async (url) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(url);
        return arrangement.timelineViewStore.value;
    }, ENTRY);
    if (!header || !canvas || !view) {
        throw new Error('The visible track and timeline geometry is unavailable');
    }
    const x = canvas.x + beat * view.pixelsPerBeat - view.scrollX;
    const y = header.y + header.height / 2;
    expect(x).toBeGreaterThan(canvas.x + 2);
    expect(x).toBeLessThan(canvas.x + canvas.width - 2);
    expect(y).toBeGreaterThan(canvas.y);
    expect(y).toBeLessThan(canvas.y + canvas.height);
    return { x, y };
}

async function exportWav(page: Page, path: string): Promise<WavData> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        for (const format of ['mp3', 'flac', 'ogg', 'opus']) {
            await expect(dialog.getByTestId(`export-format-${format}`)).toHaveAttribute('aria-checked', 'false');
        }
        const loop = dialog.getByRole('radio', { name: 'Loop region (beat 0.00 → 16.00)', exact: true });
        await loop.check();
        await expect(loop).toBeChecked();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
        for (const name of ['48.0k', '32-bit', 'As mixed', 'Off']) {
            await dialog.getByRole('button', { name, exact: true }).click();
        }
        await dialog.getByLabel('Auto-detect', { exact: true }).uncheck();
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect(dialog.getByText('Export complete.', { exact: true })).toBeVisible({ timeout: EXPORT_TIMEOUT });
        await expect(dialog.getByText(/Export failed/)).toBeHidden();
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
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
    expect(wav.channels).toHaveLength(2);
    expect(wav.length).toBe(EXPORT_FRAMES);
    return wav;
}

function expectSilence(wav: WavData, from: number, to: number): void {
    for (const [channel, samples] of wav.channels.entries()) {
        let peak = 0;
        for (let frame = from; frame < to; frame += 1) {
            peak = Math.max(peak, Math.abs(samples[frame]));
        }
        expect(peak, `channel ${channel} silence in frames [${from}, ${to})`).toBeLessThan(1e-7);
    }
}

test('WAV export repeats the original stereo period after dragging a looped audio clip to a partial final pass', async ({
    page,
}, info) => {
    test.setTimeout(EXPORT_TIMEOUT * 2 + 120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importSource(page);
    const originalClip = await readClip(page);
    expect(originalClip).toMatchObject({ type: 'audio', startBeat: 0, endBeat: 4, tempo: 120, hasLoopLength: false });
    expect(originalClip.loopEnabled).not.toBe(true);

    await page.evaluate(async (url) => {
        const { command, crdt }: typeof import('./persistedHydrationEntry') = await import(url);
        await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 16 } });
        crdt.settlePendingProjectWritesAndCaptureRevision();
    }, ENTRY);
    const baseline = await exportWav(page, info.outputPath('original-period.wav'));
    expectSilence(baseline, SOURCE_FRAMES, EXPORT_FRAMES);

    const body = await timelinePoint(page, 2);
    await page.mouse.click(body.x, body.y);
    await palette(page, 'Toggle Clip Loop');
    await expect.poll(() => readClip(page)).toMatchObject({ loopEnabled: true, loopLength: 4, endBeat: 4 });
    const edge = await timelinePoint(page, 4);
    const destination = await timelinePoint(page, 14);
    await page.mouse.move(edge.x - 2, edge.y);
    await page.mouse.down();
    await page.mouse.move(destination.x, destination.y, { steps: 8 });
    await page.mouse.up();
    await expect
        .poll(() => readClip(page))
        .toMatchObject({
            id: originalClip.id,
            startBeat: 0,
            endBeat: 14,
            loopEnabled: true,
            loopLength: 4,
            tempo: 120,
        });

    const extended = await exportWav(page, info.outputPath('extended-loop.wav'));
    const windows = [];
    for (let pass = 0; pass < 4; pass += 1) {
        const segments = pass === 3 ? 2 : 4;
        for (let segment = 0; segment < segments; segment += 1) {
            const sourceStart = segment * 24_000 + 12_000;
            const outputStart = pass * SOURCE_FRAMES + sourceStart;
            for (const channel of [0, 1] as const) {
                let signedMean = 0;
                let maximumDifference = 0;
                for (let offset = 0; offset < 512; offset += 1) {
                    const reference = baseline.channels[channel][sourceStart + offset];
                    const actual = extended.channels[channel][outputStart + offset];
                    signedMean += reference / 512;
                    maximumDifference = Math.max(maximumDifference, Math.abs(actual - reference));
                }
                const expectedSign = Math.sign(LEVELS[segment][channel]);
                expect(signedMean * expectedSign, `source segment ${segment}, channel ${channel}`).toBeGreaterThan(
                    0.02
                );
                expect(maximumDifference, `pass ${pass}, segment ${segment}, channel ${channel}`).toBeLessThan(1e-5);
                windows.push({ pass, channel, sourceStart, outputStart, signedMean, maximumDifference });
            }
        }
    }
    // The closing anti-click ramp occupies the last 144 frames at 48 kHz.
    for (const channel of [0, 1] as const) {
        let maximumDifference = 0;
        for (let beforeEnd = 512; beforeEnd > 144; beforeEnd -= 1) {
            const reference = baseline.channels[channel][48_000 - beforeEnd];
            const actual = extended.channels[channel][CLIP_END_FRAME - beforeEnd];
            expect(actual * Math.sign(LEVELS[1][channel]), `final plateau channel ${channel}`).toBeGreaterThan(0.02);
            maximumDifference = Math.max(maximumDifference, Math.abs(actual - reference));
        }
        expect(maximumDifference, `final plateau phase, channel ${channel}`).toBeLessThan(1e-5);
    }
    expectSilence(extended, CLIP_END_FRAME, EXPORT_FRAMES);
    await info.attach('extended-loop-pcm-frame-windows', {
        contentType: 'application/json',
        body: JSON.stringify({
            setupAction: 'setLoopRegion: 0–16 beats through executeAppAction',
            originalClip,
            extendedClip: await readClip(page),
            sampleRate: SAMPLE_RATE,
            sourceFrames: SOURCE_FRAMES,
            exportFrames: EXPORT_FRAMES,
            exclusiveClipEndFrame: CLIP_END_FRAME,
            windows,
        }),
    });
});
