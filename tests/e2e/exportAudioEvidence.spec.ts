import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { analyzePcmWav } from './analyzePcmWav';
import { expect, test } from './e2eTest';
import {
    LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    launch_new_project,
    setupWorkspace,
    wait_for_workspace_ready,
} from './e2eUtils';
import {
    expectNebulaMixQuality,
    MANUAL_TAIL_SECONDS,
    watchExportRun,
    WAV_BYTES_PER_SECOND,
} from './exportAudioEvidenceHarness';
import { installFilePickerCapture } from './exportFilePickerCapture';

// The browser OfflineAudioContext renders on one CPU-bound thread, and CI runners are slower
// than development machines, so a 30 s loop region keeps built shard runs short while still
// rendering the opening through its tracks and buses. The budget covers a ~60 s render on a
// runner about three times slower than a development machine, with headroom for first-paint load.
const EXPORT_COMPLETION_TIMEOUT_MS = 300_000;

// A bounded render starts at timeline zero so stateful devices hear the same history as a full
// playthrough (resolveHistoryAwareRenderContext), so a loop starting later pays for its whole
// lead-in. Beats 0-39 are the demo's opening, which keeps the render at the loop's own length. The
// ruler floors the drag start and ceils its end to whole beats.
const LOOP_START_BEAT = 0;
const LOOP_END_BEAT = 39;
// The demo holds 76 BPM until its first tempo change at beat 148, past the loop's end.
const DEMO_BPM = 76;
const LOOP_SECONDS = ((LOOP_END_BEAT - LOOP_START_BEAT) * 60) / DEMO_BPM;
const DURATION_TOLERANCE_SECONDS = 1;
// Share of the loop's own bytes the written data must reach; the tail only adds to it.
const BYTE_FLOOR_RATIO = 0.95;
// "Zoom to fit" leaves the 1280 px viewport at two pixels per beat, so these x offsets inside the
// beat ruler land at beats 0.5 and 38.5. The loop label asserted below fails loudly if the zoom
// ever changes.
const PIXELS_PER_BEAT_AFTER_FIT = 2;
const DRAG_START_X = (LOOP_START_BEAT + 0.5) * PIXELS_PER_BEAT_AFTER_FIT;
const DRAG_END_X = (LOOP_END_BEAT - 0.5) * PIXELS_PER_BEAT_AFTER_FIT;

async function setLoopRegionOnRuler(page: Page): Promise<void> {
    const ruler = page.getByLabel('Beat ruler');
    await expect(ruler).toBeVisible();
    const unzoomed = await ruler.screenshot();
    await page.keyboard.press('f');
    await expect.poll(async () => (await ruler.screenshot()).equals(unzoomed)).toBe(false);

    const box = await ruler.boundingBox();
    if (box === null) {
        throw new Error('Beat ruler has no bounding box');
    }
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + DRAG_START_X, y);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(box.x + DRAG_END_X, y, { steps: 12 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
}

test('exports a 30 s loop region of the Nebula Drift mix as a stereo WAV', async ({ page }, testInfo) => {
    test.setTimeout(EXPORT_COMPLETION_TIMEOUT_MS + 60_000);
    const configuredBaseUrl = testInfo.project.use.baseURL;
    if (typeof configuredBaseUrl !== 'string') {
        throw new TypeError('Audio export E2E requires a configured Playwright baseURL');
    }
    const findings = watchExportRun(page, new URL(configuredBaseUrl).origin);
    const capture = await installFilePickerCapture(page, testInfo.outputPath('nebula-drift-mix.wav'));
    try {
        await setupWorkspace(page);

        const launchScreen = page.getByLabel('Sourdaw — start a project');
        await expect(launchScreen).toBeVisible({ timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS });
        await page.locator('#launch-demo-project').click();
        const card = page.getByRole('button', { name: /Nebula Drift/i });
        await expect(card).toBeVisible();
        await card.click();
        await wait_for_workspace_ready(page);
        await expect(page.getByRole('button', { name: 'Nebula Drift' })).toBeVisible();

        await setLoopRegionOnRuler(page);

        const isMac = await page.evaluate(() => navigator.platform.toUpperCase().includes('MAC'));
        await page.keyboard.press(isMac ? 'Meta+Shift+E' : 'Control+Shift+E');
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
            'aria-checked',
            'false'
        );
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).toBeChecked();
        const loopRegion = dialog.getByRole('radio', {
            name: `Loop region (beat ${LOOP_START_BEAT}.00 → ${LOOP_END_BEAT}.00)`,
            exact: true,
        });
        await expect(loopRegion).toBeEnabled();
        await loopRegion.check();
        await expect(loopRegion).toBeChecked();
        await expect(dialog.getByRole('radio', { name: 'Whole project' })).not.toBeChecked();
        // Auto-detect tail defaults on, so the manual Tail-seconds field is disabled
        // and empty until it is toggled off. Toggling exposes the default (2s).
        const autoTail = dialog.getByLabel('Auto-detect');
        await expect(autoTail).toBeChecked();
        const tailInput = dialog.getByLabel('Tail seconds');
        await expect(tailInput).toBeDisabled();
        await expect(tailInput).toHaveValue('');
        await autoTail.uncheck();
        await expect(tailInput).toBeEnabled();
        await expect(tailInput).toHaveValue(String(MANUAL_TAIL_SECONDS));

        const byteFloor = LOOP_SECONDS * WAV_BYTES_PER_SECOND * BYTE_FLOOR_RATIO;
        const pickerFilename = capture.pickerFilename;
        await dialog.getByRole('button', { name: 'Export mixdown' }).click();
        // The corner Close remains available after an error, so completion must
        // come from the status rather than from any visible Close button.
        const completion = dialog.getByText(/Export complete/);
        const refusal = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await completion.isVisible()) || (await refusal.isVisible()), {
                timeout: EXPORT_COMPLETION_TIMEOUT_MS,
            })
            .toBe(true);
        await expect(refusal).toBeHidden();
        await expect(completion).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Close' })).toBeVisible();
        await capture.waitForClose();

        expect(await pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
        expect(capture.writeCount()).toBeGreaterThan(0);
        expect(capture.bytesWritten()).toBeGreaterThan(byteFloor);
        expect(capture.abortCount()).toBe(0);
        const wavBytes = await readFile(capture.path);
        const wav = analyzePcmWav(wavBytes);
        expect(wav.dataBytes).toBeGreaterThan(byteFloor);
        expect(wav.durationSeconds).toBeGreaterThan(LOOP_SECONDS + MANUAL_TAIL_SECONDS - DURATION_TOLERANCE_SECONDS);
        expect(wav.durationSeconds).toBeLessThan(LOOP_SECONDS + MANUAL_TAIL_SECONDS + DURATION_TOLERANCE_SECONDS);
        expectNebulaMixQuality(wav);
        const wavSha256 = createHash('sha256').update(wavBytes).digest('hex');
        expect(wavSha256).toMatch(/^[0-9a-f]{64}$/);
        await testInfo.attach('nebula-drift-wav-evidence', {
            body: JSON.stringify({ capturedAt: new Date().toISOString(), wavSha256, ...wav }),
            contentType: 'application/json',
        });
        await testInfo.attach('nebula-drift-stereo-wav', {
            path: capture.path,
            contentType: 'audio/wav',
        });
        findings.expectClean();
    } finally {
        if (!page.isClosed()) {
            await page.close();
        }
        await capture.dispose();
    }
});

function decodeLoopFixtureWav(bytes: Buffer): { frames: number; sample: (frame: number, channel: number) => number } {
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    let formatSeen = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const size = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        expect(start + size).toBeLessThanOrEqual(bytes.length);
        const id = bytes.toString('ascii', offset, offset + 4);
        if (id === 'fmt ') {
            expect(size).toBeGreaterThanOrEqual(16);
            expect(bytes.readUInt16LE(start)).toBe(1);
            expect(bytes.readUInt16LE(start + 2)).toBe(2);
            expect(bytes.readUInt32LE(start + 4)).toBe(48_000);
            expect(bytes.readUInt16LE(start + 12)).toBe(6);
            expect(bytes.readUInt16LE(start + 14)).toBe(24);
            formatSeen = true;
        }
        if (id === 'data') {
            expect(formatSeen).toBe(true);
            expect(size % 6).toBe(0);
            return {
                frames: size / 6,
                sample: (frame, channel) => bytes.readIntLE(start + frame * 6 + channel * 3, 3) / 0x80_0000,
            };
        }
        offset = start + size + (size % 2);
    }
    throw new Error('Loop fixture WAV has no PCM data');
}

test('loop WAV carries the visible stepped Gain lane and excludes seam markers from its dry tail', async ({
    page,
}, testInfo) => {
    test.setTimeout(EXPORT_COMPLETION_TIMEOUT_MS * 2 + 60_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const entry = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
    const fixture = await page.evaluate(async (url) => {
        const { command, audio, automation, arrangement, crdt, transport }: typeof import('./persistedHydrationEntry') =
            await import(url);
        const carrierId = crypto.randomUUID();
        const markerId = crypto.randomUUID();
        const laneId = crypto.randomUUID();
        await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        for (const [id, name] of [
            [carrierId, 'Loop carrier'],
            [markerId, 'Boundary markers'],
        ] as const) {
            await command.executeAppAction({ type: 'addTrack', payload: { id, name, kind: 'audio' } });
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === id);
            if (!track) {
                throw new Error(`Fixture track ${name} was not created`);
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: id, gain: 1, expectedGain: track.gain },
            });
        }
        const clips = [
            { trackId: carrierId, name: 'Steady stereo carrier', startBeat: 0, endBeat: 7, levels: [0.08, 0.04] },
            { trackId: markerId, name: 'Inside marker', startBeat: 2, endBeat: 2.25, levels: [0.02, 0.03] },
            { trackId: markerId, name: 'Exact end marker', startBeat: 5, endBeat: 5.25, levels: [0.12, -0.06] },
            { trackId: markerId, name: 'After end marker', startBeat: 5.5, endBeat: 5.75, levels: [-0.06, 0.11] },
        ] as const;
        for (const { levels, ...clip } of clips) {
            const buffer = new AudioBuffer({
                numberOfChannels: 2,
                length: (clip.endBeat - clip.startBeat) * 24_000,
                sampleRate: 48_000,
            });
            for (const channel of [0, 1] as const) {
                buffer.getChannelData(channel).fill(levels[channel]);
            }
            const audioBufferId = audio.cacheAudioBuffer({ buffer });
            await command.executeAppAction({ type: 'addClip', payload: { ...clip, type: 'audio', audioBufferId } });
        }
        await command.executeAppAction({ type: 'setAutomationMode', payload: { trackId: carrierId, mode: 'read' } });
        await command.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId: carrierId, parameterId: 'gain', parameterName: 'Gain', laneId },
        });
        for (const [beat, value] of [
            [0, 1],
            [3, 0.25],
            [7, 0.25],
        ] as const) {
            await command.executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId, beat, value, curve: 'step', tension: 0 },
            });
        }
        await command.executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId, enabled: true } });
        await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 1, endBeat: 5 } });
        crdt.settlePendingProjectWritesAndCaptureRevision();
        const lane = automation.automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
        return { laneId, lane, bpm: transport.transportStore.value?.tempo };
    }, entry);
    expect(fixture.bpm).toBe(120);
    expect(fixture.lane).toMatchObject({ enabled: true, parameterId: 'gain', parameterName: 'Gain', minValue: 0 });
    expect(fixture.lane?.points.map(({ beat, value, curve, tension }) => ({ beat, value, curve, tension }))).toEqual([
        { beat: 0, value: 1, curve: 'step', tension: 0 },
        { beat: 3, value: 0.25, curve: 'step', tension: 0 },
        { beat: 7, value: 0.25, curve: 'step', tension: 0 },
    ]);
    const inline = page.getByRole('button', { name: 'Inline automation', exact: true });
    await inline.click();
    const laneRow = page.locator(`[data-automation-lane-id="${fixture.laneId}"]`);
    await expect(laneRow).toBeVisible();
    await expect(laneRow).toHaveText('Gain');
    await testInfo.attach('stepped-gain-fixture', { body: await page.screenshot(), contentType: 'image/png' });

    async function captureMix(name: string, loop: boolean): Promise<ReturnType<typeof decodeLoopFixtureWav>> {
        const capture = await installFilePickerCapture(page, testInfo.outputPath(name));
        try {
            await page.getByTestId('project-name').click();
            await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
            const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
            await expect(dialog).toBeVisible();
            await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
            await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
            await dialog
                .getByRole('radio', {
                    name: loop ? 'Loop region (beat 1.00 → 5.00)' : 'Whole project',
                    exact: true,
                })
                .check();
            for (const buttonName of ['48.0k', '24-bit', 'As mixed', 'Off']) {
                await dialog.getByRole('button', { name: buttonName, exact: true }).click();
            }
            await dialog.getByLabel('Auto-detect').uncheck();
            await dialog.getByLabel('Tail seconds').fill('1');
            await expect(dialog.getByLabel('Tail seconds')).toHaveValue('1');
            await dialog.getByRole('button', { name: 'Export mixdown' }).click();
            const completion = dialog.getByText(/Export complete/);
            const refusal = dialog.getByText(/Export failed/);
            await expect
                .poll(async () => (await completion.isVisible()) || (await refusal.isVisible()), {
                    timeout: EXPORT_COMPLETION_TIMEOUT_MS,
                })
                .toBe(true);
            await expect(refusal).toBeHidden();
            await expect(completion).toBeVisible();
            await capture.waitForClose();
            expect(capture.abortCount()).toBe(0);
            expect(capture.writeCount()).toBeGreaterThan(0);
            expect(await capture.pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
            const decoded = decodeLoopFixtureWav(await readFile(capture.path));
            await expect(dialog).toBeHidden({ timeout: 10_000 });
            return decoded;
        } finally {
            await capture.dispose();
        }
    }

    const bounded = await captureMix('stepped-loop.wav', true);
    const controlLaneEnabled = await page.evaluate(
        async ({ url, laneId }) => {
            const { command, automation, crdt }: typeof import('./persistedHydrationEntry') = await import(url);
            await command.executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId, enabled: false } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
            return automation.automationStore.value?.lanes.find((lane) => lane.id === laneId)?.enabled;
        },
        { url: entry, laneId: fixture.laneId }
    );
    expect(controlLaneEnabled).toBe(false);
    const control = await captureMix('whole-project-control.wav', false);
    expect(bounded.frames).toBe(144_000);
    expect(control.frames).toBe(216_000);
    for (const channel of [0, 1]) {
        const baseline = control.sample(36_000, channel);
        expect(baseline).toBeGreaterThan(0.001);
        const markerRatios = channel === 0 ? [1.25, 2.5, 0.25] : [1.75, -0.5, 3.75];
        for (const [index, frame] of [49_000, 121_000, 133_000].entries()) {
            expect(control.sample(frame, channel) / baseline).toBeCloseTo(markerRatios[index], 4);
        }
        // Gain is unslewed a-rate; only the two samples bordering the exact step are excluded.
        // The pickup is exactly one beat; no signal search may conceal a displaced range.
        for (const [label, from, to, gain] of [
            ['immediately before step', 47_900, 47_999, 1],
            ['inside marker', 24_000, 30_000, 1],
            ['immediately after step', 48_001, 48_100, 0.25],
            ['before seam fade', 95_000, 95_500, 0.25],
        ] as const) {
            let error = 0;
            for (let frame = from; frame < to; frame++) {
                const expected = control.sample(frame + 24_000, channel) * gain;
                error = Math.max(error, Math.abs(bounded.sample(frame, channel) - expected));
            }
            expect(error, `${label}, channel ${channel}`).toBeLessThan(0.000003);
        }
        // The closing 3 ms ramp spans 144 frames; allow one frame of ramp amplitude plus PCM rounding.
        for (let frame = 95_856; frame < 96_000; frame++) {
            const fadeGain = (96_000 - frame) / 144;
            const unfaded = control.sample(frame + 24_000, channel) * 0.25;
            const error = Math.abs(bounded.sample(frame, channel) - unfaded * fadeGain);
            expect(error, `closing ramp frame ${frame}, channel ${channel}`).toBeLessThan(
                Math.abs(unfaded) / 144 + 0.000003
            );
        }
        let tailPeak = 0;
        for (let frame = 96_000; frame < bounded.frames; frame++) {
            tailPeak = Math.max(tailPeak, Math.abs(bounded.sample(frame, channel)));
        }
        expect(tailPeak, `dry tail, channel ${channel}`).toBe(0);
    }
});
