import { expect } from './e2eTest';
import { hover_track_row, launch_new_project, setupWorkspace } from './e2eUtils';

import type { Page } from '@playwright/test';

export const LOOP_TRACK_NAME = 'Loop Station input';
export const FIXTURE_INPUT_LATENCY_SECONDS = 0.007;

export type FixtureMarker = { frame: number; left: number; right: number };
export type MarkerInputWindow = Window & {
    __loopStationMarkerInput?: { signal: GainNode; schedule: (markers: FixtureMarker[]) => void };
};

/** Browser-generated stereo MediaStream, supplied only as the getUserMedia grant. */
export async function openLoopStationWithStereoInput(
    page: Page,
    options?: { markers: true; inputLatencySeconds?: number }
): Promise<string> {
    await setupWorkspace(page);
    await launch_new_project(page);
    const trackId = await page.evaluate(async (name) => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        const { getAllTracks }: typeof import('../../src/modules/Arrangement/useCases') =
            await import('/src/modules/Arrangement/useCases/index.ts');
        await executeAppAction({ type: 'addTrack', payload: { name, kind: 'audio' } }, { skipUndo: true });
        const track = getAllTracks().find((entry) => entry.name === name);
        if (!track || track.kind !== 'audio') {
            throw new Error('The fixture audio track did not mount');
        }
        return track.id;
    }, LOOP_TRACK_NAME);
    await hover_track_row(page.getByTestId(`track-arm-${trackId}`));
    await page.getByTestId(`track-arm-${trackId}`).click();
    await expect(page.getByTestId(`track-arm-${trackId}`)).toHaveAttribute('aria-label', `Disarm ${LOOP_TRACK_NAME}`);
    const monitor = page.getByRole('button', { name: new RegExp(`^Input monitoring for ${LOOP_TRACK_NAME}:`) });
    const offLabel = `Input monitoring for ${LOOP_TRACK_NAME}: Off`;
    for (let click = 0; click < 3 && (await monitor.getAttribute('aria-label')) !== offLabel; click++) {
        await monitor.click();
    }
    await expect(monitor).toHaveAttribute('aria-label', offLabel);

    const toggleDock = page.getByTestId('toggle-bottom-dock');
    if ((await toggleDock.getAttribute('aria-pressed')) === 'false') {
        await toggleDock.click();
    }
    await page.locator('#bottom-dock-tab-loopStation').click();
    const region = page.getByRole('region', { name: 'Loop station' });
    if (!options?.markers) {
        const sync = region.getByRole('button', { name: 'Sync to transport', exact: true });
        await expect(sync).toHaveAttribute('aria-pressed', 'true');
        await sync.click();
        await expect(sync).toHaveAttribute('aria-pressed', 'false');
        await expect(region.getByText('Free', { exact: true })).toBeVisible();
    }
    const arm = region.getByRole('button', { name: 'Arm loop station', exact: true });
    await expect(arm).toHaveAttribute('aria-pressed', 'false');
    await arm.click();
    await expect(arm).toHaveAttribute('aria-pressed', 'true');

    await page.evaluate(
        async ({ latency, markers }) => {
            const { getAudioContext, resumeEngine }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            await resumeEngine();
            const context = getAudioContext();
            const media = context.createMediaStreamDestination();
            if (markers) {
                const signal = context.createGain();
                signal.connect(media);
                (window as MarkerInputWindow).__loopStationMarkerInput = {
                    signal,
                    schedule: (events) => {
                        for (const { left, right, frame } of events) {
                            if (frame <= context.currentTime * context.sampleRate) {
                                throw new Error('The independently scheduled test marker is already late');
                            }
                            const source = context.createBufferSource();
                            const buffer = context.createBuffer(2, 2048, context.sampleRate);
                            buffer.getChannelData(0).fill(left);
                            buffer.getChannelData(1).fill(right);
                            source.buffer = buffer;
                            source.connect(signal);
                            source.start(frame / context.sampleRate);
                        }
                    },
                };
            } else {
                const source = context.createBufferSource();
                const buffer = context.createBuffer(2, context.sampleRate * 30, context.sampleRate);
                for (let channel = 0; channel < 2; channel++) {
                    const samples = buffer.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame++) {
                        const marker = Math.floor(frame / 307);
                        const code =
                            Math.imul(marker + (channel + 1) * 6931, 0x85eb_ca6b) ^ Math.imul(marker + 37, 0x9e37_79b1);
                        samples[frame] = ((code >>> 0) / 0xffff_ffff - 0.5) * 0.6;
                    }
                }
                source.buffer = buffer;
                source.loop = true;
                source.connect(media);
                source.start();
            }
            navigator.mediaDevices.getUserMedia = () => {
                const grant = media.stream.clone();
                const track = grant.getAudioTracks().at(0);
                if (!track || track.getSettings().channelCount !== 2) {
                    throw new Error('The synthetic microphone did not expose two real channels');
                }
                const getSettings = track.getSettings.bind(track);
                track.getSettings = () => ({ ...getSettings(), latency });
                return Promise.resolve(grant);
            };
        },
        { latency: options?.inputLatencySeconds ?? FIXTURE_INPUT_LATENCY_SECONDS, markers: options?.markers ?? false }
    );
    return trackId;
}

export async function waitForLoopStationInputFrames(page: Page, frames = 8192): Promise<void> {
    const end = (await readFixtureFrame(page)) + frames;
    await expect
        .poll(() => readFixtureFrame(page), {
            message: 'The fixture AudioContext rendered its capture window',
            timeout: 10_000,
        })
        .toBeGreaterThanOrEqual(end);
}

async function readFixtureFrame(page: Page): Promise<number> {
    return page.evaluate(async () => {
        const { getAudioContext }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const context = getAudioContext();
        return Math.round(context.currentTime * context.sampleRate);
    });
}
