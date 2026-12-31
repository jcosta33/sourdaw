import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const DURATION = 48;
const SUBJECT = { frequency: 913, levels: [0.14, 0.09] };
const REFERENCE = { frequency: 3_179, levels: [0.1, 0.16] };
const GAIN_DB = -18;
const GAIN = 10 ** (GAIN_DB / 20);

type Capture = {
    frame: number;
    beat: number;
    sampleRate: number;
    windowFrames: number;
    playing: boolean;
    interrupted: boolean;
    channels: { subject: number; reference: number; peak: number; fingerprint: number[] }[];
};

declare global {
    var rollingGainBypassWitness: { started: boolean; interrupted: boolean; unsubscribe: () => void } | undefined;
}

function toneWav(tone: typeof SUBJECT): Buffer {
    const channels = tone.levels.map((level) => {
        const samples = new Float32Array(SAMPLE_RATE * DURATION);
        for (let frame = 0; frame < samples.length; frame += 1) {
            samples[frame] = level * Math.sin((2 * Math.PI * tone.frequency * frame) / SAMPLE_RATE);
        }
        return samples;
    });
    return Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'pcm16' }));
}

async function importTrack(page: Page, index: number, name: string, tone: typeof SUBJECT): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    const add = page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track'));
    await expect(add).toBeVisible();
    await add.click();

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(index);
    const track = tracks.getByRole('row').filter({ has: page.getByText(`Audio ${index}`, { exact: true }) });
    await expect(track).toHaveCount(1);
    await track.getByText(`Audio ${index}`, { exact: true }).click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: `${name}.wav`, mimeType: 'audio/wav', buffer: toneWav(tone) });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(index);
    await expect(
        clips.getByRole('option', { name: new RegExp(`^${name}, Audio ${index}, audio clip, start beat 0, end beat `) })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);

    await expect
        .poll(() =>
            page.evaluate(
                async ({ entry, trackName, clipName, duration }) => {
                    const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entry);
                    const track = arrangement.trackStore.value?.tracks.find(
                        (candidate) => candidate.name === trackName
                    );
                    const clip = track?.clips.find((candidate) => candidate.name === clipName);
                    if (!clip?.audioBufferId) {
                        return { clips: track?.clips.length, startBeat: clip?.startBeat, ready: false };
                    }

                    const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                    return {
                        clips: track?.clips.length,
                        startBeat: clip.startBeat,
                        ready:
                            !!buffer &&
                            buffer.numberOfChannels === 2 &&
                            buffer.length === Math.round(buffer.sampleRate * duration),
                    };
                },
                { entry: ENTRY, trackName: `Audio ${index}`, clipName: name, duration: DURATION }
            )
        )
        .toEqual({ clips: 1, startBeat: 0, ready: true });
}

async function readFixture(page: Page) {
    return page.evaluate(async (entry) => {
        const { arrangement, transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        const master = tracks.find((track) => track.kind === 'master');
        return {
            selected: arrangement.trackStore.value?.selectedTrackId,
            playing: transport.transportStore.value?.isPlaying,
            looping: transport.transportStore.value?.isLooping,
            tracks: ['Audio 1', 'Audio 2'].map((name) => {
                const track = tracks.find((candidate) => candidate.name === name);
                if (!track) {
                    return null;
                }
                return {
                    id: track.id,
                    name,
                    gain: track.gain,
                    pan: track.pan,
                    muted: track.muted,
                    toMaster: track.outputId === master?.id,
                    devices: track.devices.map((device) => ({
                        id: device.id,
                        type: device.type,
                        bypassed: device.bypassed,
                        gain: device.parameterValues['gain-level'],
                    })),
                };
            }),
        };
    }, ENTRY);
}

async function prepareGain(page: Page): Promise<string> {
    const toggle = page.getByTestId('toggle-inspector');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector).toBeVisible();
    const subject = page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row')
        .filter({ has: page.getByText('Audio 1', { exact: true }) });
    await subject.getByText('Audio 1', { exact: true }).click();
    await expect
        .poll(async () => {
            const fixture = await readFixture(page);
            return fixture.selected === fixture.tracks[0]?.id;
        })
        .toBe(true);
    await inspector.getByTestId('add-device-button').click();
    await page.getByRole('menuitem', { name: 'Gain', exact: true }).click();
    await expect(inspector.getByRole('button', { name: 'Bypass Gain', exact: true })).toBeVisible();

    await expect
        .poll(async () => (await readFixture(page)).tracks[0]?.devices.map((device) => device.type))
        .toEqual(['builtin-gain']);
    const deviceId = (await readFixture(page)).tracks[0]?.devices[0]?.id;
    if (!deviceId) {
        throw new Error('Committed Gain device is missing');
    }
    await inspector.getByTestId(`device-card-${deviceId}`).click();
    const gain = inspector.getByRole('slider', { name: 'Gain', exact: true });
    await gain.dblclick();
    await gain.getByRole('textbox').fill(String(GAIN_DB));
    await gain.getByRole('textbox').press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '50');
    await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.gain).toBe(GAIN_DB);
    await inspector.getByRole('button', { name: 'Back to track Audio 1', exact: true }).click();
    await expect(inspector.getByTestId(`device-bypass-${deviceId}`)).toHaveAttribute('aria-pressed', 'false');

    const fixture = await readFixture(page);
    const [wet, dry] = fixture.tracks;
    expect(wet).toBeDefined();
    expect(dry).toBeDefined();
    expect(wet?.gain).toBeGreaterThan(0);
    expect(wet?.gain).toBe(dry?.gain);
    expect(wet?.devices[0]).toMatchObject({ type: 'builtin-gain', bypassed: false, gain: GAIN_DB });
    for (const track of fixture.tracks) {
        expect(track).toMatchObject({ pan: 0, muted: false, toMaster: true });
    }
    expect(dry?.devices).toEqual([]);
    expect(fixture.playing).toBe(false);
    expect(fixture.looping).toBe(false);
    return deviceId;
}

async function captureMaster(page: Page): Promise<Capture> {
    return page.evaluate(
        async ({ entry, subjectFrequency, referenceFrequency }) => {
            const { audio, transport }: typeof import('./persistedHydrationEntry') = await import(entry);
            const { left, right } = audio.getMasterStereoAnalysers();
            const context = left.context;
            const amplitude = (samples: Float32Array, frequency: number): number => {
                let cosine = 0;
                let sine = 0;
                let weightSum = 0;
                for (let frame = 0; frame < samples.length; frame += 1) {
                    const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * frame) / (samples.length - 1));
                    const phase = (2 * Math.PI * frequency * frame) / context.sampleRate;
                    cosine += samples[frame] * weight * Math.cos(phase);
                    sine += samples[frame] * weight * Math.sin(phase);
                    weightSum += weight;
                }
                return (2 * Math.hypot(cosine, sine)) / weightSum;
            };
            return {
                frame: Math.floor(context.currentTime * context.sampleRate),
                beat: transport.playheadPositionRef.current,
                sampleRate: context.sampleRate,
                windowFrames: Math.max(left.fftSize, right.fftSize),
                playing: transport.transportStore.value?.isPlaying === true,
                interrupted: globalThis.rollingGainBypassWitness?.interrupted ?? true,
                channels: [left, right].map((analyser) => {
                    const samples = new Float32Array(analyser.fftSize);
                    analyser.getFloatTimeDomainData(samples);
                    let peak = 0;
                    for (const sample of samples) {
                        peak = Math.max(peak, Math.abs(sample));
                    }
                    return {
                        subject: amplitude(samples, subjectFrequency),
                        reference: amplitude(samples, referenceFrequency),
                        peak,
                        fingerprint: Array.from(samples.subarray(0, 8)),
                    };
                }),
            };
        },
        { entry: ENTRY, subjectFrequency: SUBJECT.frequency, referenceFrequency: REFERENCE.frequency }
    );
}

test('Gain bypass and re-enable change stereo Master PCM while playback continues', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importTrack(page, 1, 'gain-subject', SUBJECT);
    await importTrack(page, 2, 'gain-reference', REFERENCE);
    const deviceId = await prepareGain(page);
    const bypass = page.getByTestId(`device-bypass-${deviceId}`);
    const evidence: { phase: string; capture: Capture }[] = [];

    await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const witness: NonNullable<typeof globalThis.rollingGainBypassWitness> = {
            started: false,
            interrupted: false,
            unsubscribe: () => undefined,
        };
        witness.unsubscribe = transport.transportStore.subscribe((state) => {
            if (state?.isPlaying) {
                witness.started = true;
            } else if (witness.started) {
                witness.interrupted = true;
            }
        });
        globalThis.rollingGainBypassWitness = witness;
    }, ENTRY);

    async function observe(phase: string, expectedGain: number, reference?: Capture): Promise<Capture> {
        const anchor = await captureMaster(page);
        let previous = anchor;
        let latest = anchor;
        let consecutive = 0;
        await expect
            .poll(
                async () => {
                    latest = await captureMaster(page);
                    evidence.push({ phase, capture: latest });
                    if (evidence.length > 60) {
                        evidence.shift();
                    }
                    const fresh =
                        latest.frame > anchor.frame + 2 * latest.windowFrames &&
                        latest.frame > previous.frame + latest.windowFrames &&
                        latest.beat > previous.beat;
                    const changedPcm = latest.channels.every((channel, index) =>
                        channel.fingerprint.some(
                            (sample, sampleIndex) => sample !== previous.channels[index].fingerprint[sampleIndex]
                        )
                    );
                    const audible = latest.channels.every((channel, index) => {
                        const normalizedRatio =
                            (channel.subject / channel.reference) * (REFERENCE.levels[index] / SUBJECT.levels[index]);
                        const stableReference =
                            !reference || Math.abs(channel.reference / reference.channels[index].reference - 1) < 0.15;
                        return (
                            channel.reference > 0.005 &&
                            channel.peak < 0.9 &&
                            stableReference &&
                            Math.abs(normalizedRatio / expectedGain - 1) < 0.15
                        );
                    });
                    const valid = fresh && changedPcm && latest.playing && !latest.interrupted && audible;
                    previous = latest;
                    consecutive = valid ? consecutive + 1 : 0;
                    return consecutive;
                },
                {
                    message: `${phase}: fresh stereo Master PCM with advancing playback`,
                    timeout: 8_000,
                    intervals: [100, 150],
                }
            )
            .toBe(3);
        return latest;
    }

    try {
        await page.getByTestId('transport-play').click();
        await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Pause');
        const active = await observe('active -18 dB', GAIN);

        await expect(bypass).toHaveAttribute('aria-label', 'Bypass Gain');
        await bypass.click();
        await expect(bypass).toHaveAttribute('aria-label', 'Enable Gain');
        await expect(bypass).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.bypassed).toBe(true);
        const bypassed = await observe('bypassed', 1, active);

        await bypass.click();
        await expect(bypass).toHaveAttribute('aria-label', 'Bypass Gain');
        await expect(bypass).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.bypassed).toBe(false);
        const restored = await observe('re-enabled -18 dB', GAIN, active);
        expect(bypassed.beat).toBeGreaterThan(active.beat);
        expect(restored.beat).toBeGreaterThan(bypassed.beat);
        for (const [index, channel] of bypassed.channels.entries()) {
            expect(Math.abs((channel.subject / active.channels[index].subject) * GAIN - 1)).toBeLessThan(0.15);
            expect(Math.abs(restored.channels[index].subject / active.channels[index].subject - 1)).toBeLessThan(0.15);
        }
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.gain).toBe(GAIN_DB);
    } finally {
        try {
            await testInfo.attach('rolling-gain-bypass-master-stereo-pcm', {
                body: Buffer.from(
                    JSON.stringify({ subject: SUBJECT, reference: REFERENCE, gainDb: GAIN_DB, evidence }, null, 2)
                ),
                contentType: 'application/json',
            });
        } finally {
            try {
                await page.evaluate(() => {
                    globalThis.rollingGainBypassWitness?.unsubscribe();
                    globalThis.rollingGainBypassWitness = undefined;
                });
            } finally {
                await page.getByTestId('transport-stop').click();
                await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
            }
        }
    }
});
