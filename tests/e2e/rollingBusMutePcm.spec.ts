import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const WET = { frequency: 750, levels: [0.16, 0.1] };
const DRY = { frequency: 2_250, levels: [0.12, 0.2] };

type Capture = {
    frame: number;
    beat: number;
    sampleRate: number;
    windowFrames: number;
    playing: boolean;
    interrupted: boolean;
    channels: { wet: number; dry: number }[];
};

declare global {
    var rollingBusMuteWitness: { started: boolean; interrupted: boolean; unsubscribe: () => void } | undefined;
}

function toneWav(tone: typeof WET): Buffer {
    const channels = tone.levels.map((level) => {
        const samples = new Float32Array(SAMPLE_RATE * 32);
        for (let frame = 0; frame < samples.length; frame += 1) {
            samples[frame] = level * Math.sin((2 * Math.PI * tone.frequency * frame) / SAMPLE_RATE);
        }
        return samples;
    });
    return Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'pcm16' }));
}

async function importTrack(page: Page, index: number, name: string, buffer: Buffer): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await expect(page.getByRole('option', { name: /^Add Audio Track/ })).toBeVisible();
    await palette.press('Enter');

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(index);
    const track = tracks.getByRole('row').filter({ has: page.getByText(`Audio ${index}`, { exact: true }) });
    await expect(track).toHaveCount(1);
    await track.click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    await (await chooser).setFiles({ name: `${name}.wav`, mimeType: 'audio/wav', buffer });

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
}

async function setFader(page: Page, slider: Locator, title: 'Track' | 'Master', value: '0 dB' | '-∞') {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const promptName = `Enter ${title.toLowerCase()} gain`;
    const prompt = page.getByRole('dialog', { name: promptName, exact: true });
    await prompt.getByRole('textbox', { name: promptName, exact: true }).fill(value);
    await prompt.getByRole('button', { name: 'Set gain', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(slider).toHaveAttribute('aria-valuenow', value === '-∞' ? '0' : '1');
}

async function prepareMixer(page: Page): Promise<Locator> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Create Bus' }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByText('Bus 1', { exact: true }).first()).toBeVisible();

    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    await expect(mixer).toBeVisible();
    await page.getByRole('button', { name: 'Mixer options' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Sends', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Inputs and Outputs', exact: true }).click();
    await page.keyboard.press('Escape');

    const wet = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true });
    const dry = mixer.getByRole('row', { name: 'Audio 2 channel', exact: true });
    const bus = mixer.getByRole('row', { name: 'Bus 1 channel', exact: true });
    for (const [row, name, gain] of [
        [wet, 'Audio 1', '-∞'],
        [dry, 'Audio 2', '0 dB'],
        [bus, 'Bus 1', '0 dB'],
    ] as const) {
        await expect(row.getByRole('button', { name: 'Master', exact: true })).toBeVisible();
        await expect(row.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
        await expect(row.getByRole('slider', { name: `${name} pan`, exact: true })).toHaveAttribute(
            'aria-valuenow',
            '0'
        );
        await setFader(page, row.getByRole('slider', { name: `${name} gain`, exact: true }), 'Track', gain);
    }
    await setFader(
        page,
        page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain' }),
        'Master',
        '0 dB'
    );
    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select Master Track', exact: true }).click();
    const trim = page.getByTestId('inspector-track-gain');
    await trim.getByRole('spinbutton').dblclick();
    await trim.getByRole('textbox').fill('0');
    await trim.getByRole('textbox').press('Enter');
    await expect(trim.getByRole('spinbutton')).toHaveAttribute('aria-valuetext', '0.0 dB');

    const readFixture = () =>
        page.evaluate(async (entryPath) => {
            const { arrangement, transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const saved = arrangement.trackStore.value?.tracks ?? [];
            const master = saved.find((track) => track.kind === 'master');
            const bus = saved.find((track) => track.name === 'Bus 1');
            const wet = saved.find((track) => track.name === 'Audio 1');
            const dry = saved.find((track) => track.name === 'Audio 2');
            const wetSend = wet?.sends.find((send) => send.busId === bus?.id);
            return {
                mainGain: transport.transportStore.value?.masterGain,
                playing: transport.transportStore.value?.isPlaying,
                looping: transport.transportStore.value?.isLooping,
                wetSend: wetSend && { level: wetSend.level, preFader: wetSend.preFader },
                drySendLevel: dry?.sends.find((send) => send.busId === bus?.id)?.level ?? 0,
                master: master && { gain: master.gain, pan: master.pan, muted: master.muted },
                tracks: ['Audio 1', 'Audio 2', 'Bus 1'].map((name) => {
                    const track = saved.find((candidate) => candidate.name === name);
                    return (
                        track && {
                            name,
                            gain: track.gain,
                            pan: track.pan,
                            muted: track.muted,
                            toMaster: track.outputId === master?.id,
                            clips: track.clips.map((clip) => ({ name: clip.name, startBeat: clip.startBeat })),
                        }
                    );
                }),
            };
        }, ENTRY);

    const send = wet.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await send.focus();
    await page.keyboard.press('End');
    await expect.poll(async () => (await readFixture()).wetSend).toEqual({ level: 1, preFader: false });
    await send.press('Shift+F10');
    await page.getByRole('menuitemcheckbox', { name: 'Pre-fader' }).click();
    await expect(wet.getByRole('group', { name: 'Bus 1, pre-fader', exact: true })).toBeVisible();
    await expect(dry.getByRole('slider', { name: 'Send to Bus 1', exact: true })).toHaveAttribute('aria-valuenow', '0');

    await expect.poll(readFixture).toEqual({
        mainGain: 100,
        playing: false,
        looping: false,
        wetSend: { level: 1, preFader: true },
        drySendLevel: 0,
        master: { gain: 1, pan: 0, muted: false },
        tracks: [
            {
                name: 'Audio 1',
                gain: 0,
                pan: 0,
                muted: false,
                toMaster: true,
                clips: [{ name: 'wet-tone', startBeat: 0 }],
            },
            {
                name: 'Audio 2',
                gain: 1,
                pan: 0,
                muted: false,
                toMaster: true,
                clips: [{ name: 'dry-tone', startBeat: 0 }],
            },
            { name: 'Bus 1', gain: 1, pan: 0, muted: false, toMaster: true, clips: [] },
        ],
    });
    return bus;
}

async function captureMaster(page: Page): Promise<Capture> {
    return page.evaluate(
        async ({ entryPath, wetFrequency, dryFrequency }) => {
            const { audio, transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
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
                interrupted: globalThis.rollingBusMuteWitness?.interrupted ?? true,
                channels: [left, right].map((analyser) => {
                    const samples = new Float32Array(analyser.fftSize);
                    analyser.getFloatTimeDomainData(samples);
                    return { wet: amplitude(samples, wetFrequency), dry: amplitude(samples, dryFrequency) };
                }),
            };
        },
        { entryPath: ENTRY, wetFrequency: WET.frequency, dryFrequency: DRY.frequency }
    );
}

test('muting a send-fed bus while playing removes only its stereo PCM and unmute restores it', async ({
    page,
}, testInfo) => {
    test.setTimeout(240_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importTrack(page, 1, 'wet-tone', toneWav(WET));
    await importTrack(page, 2, 'dry-tone', toneWav(DRY));
    const bus = await prepareMixer(page);
    const evidence: { phase: string; capture: Capture }[] = [];

    await page.evaluate(async (entryPath) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entryPath);
        const witness: NonNullable<typeof globalThis.rollingBusMuteWitness> = {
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
        globalThis.rollingBusMuteWitness = witness;
    }, ENTRY);

    let previous: Capture | undefined;
    async function observePhase(phase: string, accepts: (capture: Capture) => boolean): Promise<Capture> {
        let consecutive = 0;
        let latest: Capture | undefined;
        await expect
            .poll(
                async () => {
                    latest = await captureMaster(page);
                    evidence.push({ phase, capture: latest });
                    if (evidence.length > 60) {
                        evidence.shift();
                    }
                    const advanced =
                        !previous ||
                        (latest.frame > previous.frame + latest.windowFrames && latest.beat > previous.beat);
                    const valid = advanced && latest.playing && !latest.interrupted && accepts(latest);
                    previous = latest;
                    consecutive = valid ? consecutive + 1 : 0;
                    return consecutive;
                },
                {
                    message: `${phase}: fresh stereo Master PCM with advancing playback`,
                    timeout: 8_000,
                    intervals: [50, 100, 150],
                }
            )
            .toBe(4);
        if (!latest) {
            throw new Error(`Missing ${phase} Master PCM`);
        }
        return latest;
    }

    try {
        const play = page.getByTestId('transport-play');
        await expect(play).toHaveAttribute('aria-label', 'Play');
        await play.click();
        await expect(play).toHaveAttribute('aria-label', 'Pause');
        const baseline = await observePhase('baseline', (capture) =>
            capture.channels.every(
                (channel, index) =>
                    Math.abs(channel.wet / WET.levels[index] - 1) < 0.15 &&
                    Math.abs(channel.dry / DRY.levels[index] - 1) < 0.15
            )
        );

        await bus.getByRole('button', { name: 'Mute', exact: true }).click();
        await expect(bus.getByRole('button', { name: 'Unmute', exact: true })).toBeVisible();
        const muted = await observePhase('muted', (capture) =>
            capture.channels.every(
                (channel, index) =>
                    channel.wet < baseline.channels[index].wet * 0.03 &&
                    Math.abs(channel.dry / baseline.channels[index].dry - 1) < 0.15
            )
        );
        expect(muted.beat).toBeGreaterThan(baseline.beat);

        await bus.getByRole('button', { name: 'Unmute', exact: true }).click();
        await expect(bus.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
        const restored = await observePhase('restored', (capture) =>
            capture.channels.every(
                (channel, index) =>
                    Math.abs(channel.wet / baseline.channels[index].wet - 1) < 0.15 &&
                    Math.abs(channel.dry / baseline.channels[index].dry - 1) < 0.15
            )
        );
        expect(restored.beat).toBeGreaterThan(muted.beat);
    } finally {
        await testInfo.attach('rolling-bus-mute-master-pcm', {
            body: Buffer.from(JSON.stringify({ wet: WET, dry: DRY, evidence }, null, 2)),
            contentType: 'application/json',
        });
        await page.evaluate(() => {
            globalThis.rollingBusMuteWitness?.unsubscribe();
            globalThis.rollingBusMuteWitness = undefined;
        });
        await page.getByTestId('transport-stop').click();
        await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
    }
});
