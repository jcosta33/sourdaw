import { expect, test } from './e2eTest';
import {
    LOOP_TRACK_NAME,
    openLoopStationWithStereoInput,
    waitForLoopStationInputFrames,
    type MarkerInputWindow,
} from './loopStationAudioFixture';
import {
    attachFixedCaptureProbe,
    attachFixedOutputProbe,
    readFixedCapture,
    readFixedReplay,
} from './loopStationFixedFirstPassObserver';

import type { Page } from '@playwright/test';

async function setRollingScore(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });
        await executeAppAction({ type: 'addTimeSignatureChange', payload: { beat: 6, numerator: 5, denominator: 8 } });
        for (const [beat, tempo] of [
            [0, 60],
            [6, 120],
        ] as const) {
            await executeAppAction({
                type: 'editTempoMap',
                payload: { edit: { type: 'add', beat, tempo, curve: 'instant' } },
            });
        }
    });
}

async function scheduleRollingMarkers(page: Page) {
    return page.evaluate(async () => {
        const { getAudioContext }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { playheadClockRef }: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const input = (window as MarkerInputWindow).__loopStationMarkerInput;
        if (!input) {
            throw new Error('The stereo marker source is unavailable');
        }
        const deadline = performance.now() + 10_000;
        while (playheadClockRef.beat <= 0.2) {
            if (performance.now() >= deadline) {
                throw new Error('The transport did not begin rolling for the marker schedule');
            }
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        if (playheadClockRef.beat >= 1.5) {
            throw new Error(`The first-bar Record window was missed at beat ${playheadClockRef.beat}`);
        }
        const { sampleRate: rate } = getAudioContext();
        // At 60 BPM, beat 3 is three seconds from the origin. From there
        // one 3/4 bar is three seconds and one 5/8 bar at 120 BPM is 1.25 seconds.
        const origin = playheadClockRef.audioTimeSeconds - playheadClockRef.beat;
        const start = Math.round((origin + 3) * rate);
        const end = Math.round((origin + 7.25) * rate);
        const markers = [
            { frame: start - Math.round(0.45 * rate), left: 0.35, right: 0.11 },
            { frame: start + Math.round(0.3 * rate), left: 0.42, right: -0.21 },
            { frame: end - Math.round(0.45 * rate), left: -0.28, right: 0.42 },
            { frame: end + Math.round(0.25 * rate), left: -0.39, right: -0.25 },
        ];
        input.schedule(markers);
        return { start, end, period: end - start, rate, markers };
    });
}

function assertStereoReplay(
    replay: Awaited<ReturnType<typeof readFixedReplay>>,
    expected: Awaited<ReturnType<typeof scheduleRollingMarkers>>
) {
    expect(replay.launchCount).toBe(1);
    expect(replay.launch.frame).toBeGreaterThanOrEqual(expected.end);
    expect(replay.firstFullPassStart).toBeGreaterThanOrEqual(replay.launch.frame);
    expect((replay.firstFullPassStart - expected.end) % expected.period).toBe(0);
    expect(replay.launch).toMatchObject({ frames: expected.period, channels: 2 });
    expect(Math.round(replay.launch.offset * expected.rate)).toBe(
        (replay.launch.frame - expected.end) % expected.period
    );
    expect(
        replay.reference.map(({ from, until, left, right }) => ({
            frame: from,
            frames: until - from,
            left: Math.round(left * 100) / 100,
            right: Math.round(right * 100) / 100,
        }))
    ).toEqual(expected.markers.map((marker) => ({ ...marker, frames: 2048 })));
    const before = replay.input.at(0);
    const first = replay.input.at(1);
    const second = replay.input.at(2);
    expect(replay.input).toHaveLength(3);
    if (!before || !first || !second) {
        throw new Error('Missing actual recorder-inlet markers');
    }
    expect(before.until).toBeLessThanOrEqual(expected.start);
    expect(first.from).toBeGreaterThan(expected.start + replay.offset);
    expect(second.until).toBeLessThanOrEqual(expected.end);

    expect(replay.output).toHaveLength(4);
    for (const [index, marker] of replay.output.entries()) {
        const input = index % 2 === 0 ? first : second;
        const pass = Math.floor(index / 2);
        expect(marker.from).toBe(
            replay.firstFullPassStart + pass * expected.period + input.from - expected.start - replay.offset
        );
        expect(marker.until - marker.from).toBe(input.until - input.from);
        expect(Math.sign(marker.left)).toBe(Math.sign(input.left));
        expect(Math.sign(marker.right)).toBe(Math.sign(input.right));
        expect(marker.left / marker.right).toBeCloseTo(input.left / input.right, 3);
    }
    const firstPass = replay.output.at(0);
    const secondPass = replay.output.at(2);
    if (!firstPass || !secondPass) {
        throw new Error('Missing the rendered first and second repetitions');
    }
    expect(secondPass.from - firstPass.from).toBe(expected.period);
}

test('Length and Record capture two physical bars and play automatically', async ({ page }, testInfo) => {
    const trackId = await openLoopStationWithStereoInput(page, { markers: true });
    await setRollingScore(page);
    await attachFixedCaptureProbe(page);
    await attachFixedOutputProbe(page, trackId);
    const region = page.getByRole('region', { name: 'Loop station' });
    const length = region.getByRole('spinbutton');
    await length.fill('2');
    await length.press('Enter');
    await expect(length).toHaveValue('2');
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();

    await page.getByTestId('transport-play').click();
    const expected = await scheduleRollingMarkers(page);
    await region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Record queued', { exact: true })).toBeVisible();
    // The queued pass can be called off from the disc; the record key waits.
    await expect(region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true })).toBeEnabled();
    await expect(
        region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
    ).toBeDisabled();
    await expect
        .poll(async () => (await readFixedCapture(page)).publication?.start, { timeout: 6_000 })
        .toBe(expected.start);
    await expect(
        region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
    ).toBeDisabled();
    await expect(
        region.getByText('Playing', { exact: true }),
        'The selected length finishes without pressing Finish or Play'
    ).toBeVisible({ timeout: 10_000 });

    const capture = await readFixedCapture(page);
    const replay = await readFixedReplay(page, expected);
    await testInfo.attach('fixed-first-pass-frames', {
        body: JSON.stringify({ expected, capture, replay }, null, 2),
        contentType: 'application/json',
    });
    expect(capture.stops).toEqual([expected.end]);
    expect(capture.publication).toEqual({ start: expected.start, samples: 2 * expected.period });
    expect(capture.stoppedSamples).toBe(2 * expected.period);
    expect(capture.finalized).toEqual({
        start: expected.start,
        frames: expected.period,
        rate: expected.rate,
        channels: 2,
    });
    assertStereoReplay(replay, expected);

    await region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Stopped', { exact: true })).toBeVisible();
});

test('a parked transport records immediately and zero still waits for Finish', async ({ page }, testInfo) => {
    await openLoopStationWithStereoInput(page);
    const region = page.getByRole('region', { name: 'Loop station' });
    const sync = region.getByRole('button', { name: 'Sync to transport', exact: true });
    await expect(sync).toHaveAttribute('aria-pressed', 'false');
    await sync.click();
    await expect(sync).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(async () => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 5, denominator: 8 } });
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
    });
    await attachFixedCaptureProbe(page);

    const length = region.getByRole('spinbutton');
    await length.fill('1');
    await length.press('Enter');
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    await region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible({ timeout: 8_000 });

    const capture = await readFixedCapture(page);
    const { finalized } = capture;
    if (!finalized) {
        throw new Error('The stopped-transport pass did not finalize stereo PCM');
    }
    expect(finalized.channels).toBe(2);
    expect(finalized.frames).toBe(1.25 * finalized.rate);
    expect(capture.stops).toEqual([finalized.start + finalized.frames]);
    expect(capture.publication).toEqual({ start: finalized.start, samples: 2 * finalized.frames });
    expect(
        await page.evaluate(async () => {
            const { transportStore }: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return transportStore.value?.isPlaying;
        })
    ).toBe(false);
    await testInfo.attach('stopped-transport-frames', {
        body: JSON.stringify(capture, null, 2),
        contentType: 'application/json',
    });

    await region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await length.fill('0');
    await length.press('Enter');
    await region
        .getByRole('button', { name: `New slot, row 2 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    await region.getByRole('button', { name: `Record or overdub slot 2 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    const manualFinish = region.getByRole('button', {
        name: `Finish slot 2 on ${LOOP_TRACK_NAME}`,
        exact: true,
    });
    await expect(manualFinish).toBeEnabled();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    await waitForLoopStationInputFrames(page);
    await manualFinish.click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
});
