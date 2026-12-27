import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page, type TestInfo } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

test.use({ launchOptions: { args: ['--mute-audio'] } });

async function captureMix(page: Page, info: TestInfo, label: string): Promise<Float32Array> {
    const capture = await installFilePickerCapture(page, info.outputPath(`${label}.wav`));
    try {
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await dialog.getByRole('radio', { name: 'Whole project' }).check();
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        const autoTail = dialog.getByLabel('Auto-detect');
        await autoTail.uncheck();
        await dialog.getByLabel('Tail seconds').fill('0');
        await expect(dialog.getByLabel('Tail seconds')).toHaveValue('0');
        await dialog.getByRole('button', { name: '44.1k', exact: true }).click();
        await expect(dialog.getByRole('button', { name: '44.1k', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await dialog.getByRole('button', { name: '24-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'Off', exact: true }).click();
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();
        await expect(dialog.getByText(/Export complete/)).toBeVisible({ timeout: 120_000 });
        await capture.waitForClose();
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(44);
        const bytes = await readFile(capture.path);
        expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
        expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
        expect(bytes.readUInt16LE(22)).toBe(2);
        expect(bytes.readUInt32LE(24)).toBe(44_100);
        expect(bytes.readUInt16LE(34)).toBe(24);
        const decoded = await page.evaluate(async (base64) => {
            const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
            const context = new OfflineAudioContext(2, 1, 44_100);
            const buffer = await context.decodeAudioData(bytes.buffer);
            return { sampleRate: buffer.sampleRate, samples: Array.from(buffer.getChannelData(0)) };
        }, bytes.toString('base64'));
        expect(decoded.sampleRate).toBe(44_100);
        expect(decoded.samples).toHaveLength(88_200);
        await expect(dialog).toBeHidden({ timeout: 10_000 });
        return Float32Array.from(decoded.samples);
    } finally {
        await capture.dispose();
    }
}

function differenceRms(a: Float32Array, b: Float32Array, duration: number, derivative: boolean): number {
    const start = Math.round(0.5 * 44_100);
    const end = start + Math.round(duration * 44_100);
    let sum = 0;
    for (let frame = start + 1; frame < end; frame++) {
        const difference = (a[frame] ?? 0) - (b[frame] ?? 0);
        const previous = (a[frame - 1] ?? 0) - (b[frame - 1] ?? 0);
        sum += (derivative ? difference - previous : difference) ** 2;
    }
    return Math.sqrt(sum / (end - start - 1));
}

test.describe('Grand Boule session voicing in WAV export', () => {
    for (const { label, pitch, duration, derivative } of [
        { label: 'Stretch', pitch: 108, duration: 0.025, derivative: false },
        { label: 'Bite', pitch: 60, duration: 0.006, derivative: true },
    ]) {
        test(`${label} reaches a fresh note`, async ({ page }, info) => {
            test.setTimeout(420_000);
            await setupWorkspace(page);
            await launch_new_project(page);
            await open_browser_instrument({ page, instrument: 'Grand Boule' });
            const deviceId = await page.evaluate(
                async ({ entry, pitch: note }) => {
                    const { arrangement, command, crdt }: typeof import('./persistedHydrationEntry') = await import(
                        entry
                    );
                    const track = arrangement.trackStore.value?.tracks.find((item) =>
                        item.devices.some((device) => device.type === 'grand-boule')
                    );
                    if (!track) {
                        throw new Error('Grand Boule track is missing');
                    }
                    const clipId = crypto.randomUUID();
                    await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
                    await command.executeAppAction({
                        type: 'addClip',
                        payload: {
                            id: clipId,
                            trackId: track.id,
                            name: 'Voicing note',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'midi',
                        },
                    });
                    await command.executeAppAction({
                        type: 'addNotes',
                        payload: { clipId, notes: [{ pitch: note, velocity: 100, startBeat: 1, duration: 1 }] },
                    });
                    crdt.settlePendingProjectWritesAndCaptureRevision();
                    const device = track.devices.find((item) => item.type === 'grand-boule');
                    if (!device) {
                        throw new Error('Grand Boule device is missing');
                    }
                    return device.id;
                },
                { entry: ENTRY, pitch }
            );

            const slider = page.getByRole('slider', { name: label, exact: true });
            await expect(slider).toHaveAttribute('aria-valuenow', '1');
            const close = page.getByRole('button', { name: 'Close Grand Boule', exact: true });
            await close.click();
            await expect(close).toBeHidden();
            const reference = await captureMix(page, info, `${label}-reference`);
            const repeat = await captureMix(page, info, `${label}-repeat`);
            const inspector = page.getByRole('button', { name: 'Toggle inspector' });
            if ((await inspector.getAttribute('aria-pressed')) !== 'true') {
                await inspector.click();
            }
            const card = page.getByTestId(`device-card-${deviceId}`);
            await expect(card).toHaveCount(1);
            await card.click();
            await expect(slider).toHaveAttribute('aria-valuenow', '1');
            await slider.focus();
            await page.keyboard.press('Home');
            await expect(slider).toHaveAttribute('aria-valuenow', '0');
            await close.click();
            await expect(close).toBeHidden();
            const zero = await captureMix(page, info, `${label}-zero`);
            const start = Math.round(0.5 * 44_100);
            const end = start + Math.round(duration * 44_100);
            expect(repeat.length).toBe(reference.length);
            expect(zero.length).toBe(reference.length);
            expect(reference.length).toBeGreaterThanOrEqual(end);
            const levels = [reference, repeat, zero].map((samples) => {
                let energy = 0;
                for (let frame = start; frame < end; frame++) {
                    energy += samples[frame] ** 2;
                }
                return Math.sqrt(energy / (end - start));
            });
            const repeatDifference = differenceRms(reference, repeat, duration, derivative);
            const voicingDifference = differenceRms(reference, zero, duration, derivative);
            await info.attach(`${label}-pcm-metrics`, {
                body: JSON.stringify({ levels, repeatDifference, voicingDifference }),
                contentType: 'application/json',
            });
            for (const level of levels) {
                expect(Number.isFinite(level)).toBe(true);
                expect(level).toBeGreaterThan(0.0001);
            }
            expect(repeatDifference).toBeLessThanOrEqual(0.000001);
            expect(voicingDifference).toBeGreaterThan(Math.max(0.000001, 10 * repeatDifference));
        });
    }
});
