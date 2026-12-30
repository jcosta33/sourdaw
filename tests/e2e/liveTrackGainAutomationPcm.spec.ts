import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SUBJECT = { frequency: 750, levels: [0.16, 0.1] };
const DRY = { frequency: 2_250, levels: [0.12, 0.2] };

declare global {
    var liveTrackGainWitness: { started: boolean; interrupted: boolean; unsubscribe: () => void } | undefined;
}

async function prepareFixture(page: Page) {
    return page.evaluate(
        async ({ entry, subject, dry }) => {
            const {
                command,
                audio,
                arrangement,
                automation,
                crdt,
                transport,
            }: typeof import('./persistedHydrationEntry') = await import(entry);
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
            const initialMaster = arrangement.trackStore.value?.tracks.find((track) => track.kind === 'master');
            if (!initialMaster) {
                throw new Error('Missing Master strip');
            }
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: initialMaster.id, gain: 1, expectedGain: initialMaster.gain },
            });

            const trackIds: string[] = [];
            for (const [name, tone] of [
                ['Gain subject', subject],
                ['Dry reference', dry],
            ] as const) {
                const id = crypto.randomUUID();
                trackIds.push(id);
                await command.executeAppAction({ type: 'addTrack', payload: { id, name, kind: 'audio' } });
                const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === id);
                if (!track) {
                    throw new Error(`Missing fixture track ${name}`);
                }
                await command.executeAppAction({
                    type: 'setTrackGain',
                    payload: { trackId: id, gain: 1, expectedGain: track.gain },
                });
                const rate = audio.getAudioContext().sampleRate;
                const buffer = new AudioBuffer({ numberOfChannels: 2, length: rate * 24, sampleRate: rate });
                for (const channel of [0, 1] as const) {
                    const samples = buffer.getChannelData(channel);
                    for (let frame = 0; frame < samples.length; frame += 1) {
                        samples[frame] = tone.levels[channel] * Math.sin((2 * Math.PI * tone.frequency * frame) / rate);
                    }
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer });
                await command.executeAppAction({
                    type: 'addClip',
                    payload: { trackId: id, name, startBeat: 0, endBeat: 48, type: 'audio', audioBufferId },
                });
            }

            const laneId = crypto.randomUUID();
            await command.executeAppAction({
                type: 'setAutomationMode',
                payload: { trackId: trackIds[0], mode: 'read' },
            });
            await command.executeAppAction({
                type: 'addAutomationLane',
                payload: { trackId: trackIds[0], parameterId: 'gain', parameterName: 'Gain', laneId },
            });
            for (const [beat, value] of [
                [0, 1],
                [20, 0.25],
                [48, 0.25],
            ] as const) {
                await command.executeAppAction({
                    type: 'addAutomationPoint',
                    payload: { laneId, beat, value, curve: 'step', tension: 0 },
                });
            }
            await command.executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId, enabled: true } });
            crdt.settlePendingProjectWritesAndCaptureRevision();

            const tracks = arrangement.trackStore.value?.tracks;
            if (!tracks) {
                throw new Error('Fixture tracks are not ready');
            }
            const master = tracks.find((track) => track.kind === 'master');
            return {
                laneId,
                subjectTrackId: trackIds[0],
                lane: automation.automationStore.value?.lanes.find((lane) => lane.id === laneId),
                laneCount: automation.automationStore.value?.lanes.length,
                transport: {
                    tempo: transport.transportStore.value?.tempo,
                    masterGain: transport.transportStore.value?.masterGain,
                    playing: transport.transportStore.value?.isPlaying,
                    looping: transport.transportStore.value?.isLooping,
                    beat: transport.playheadPositionRef.current,
                },
                master: master && {
                    gain: master.gain,
                    pan: master.pan,
                    muted: master.muted,
                    devices: master.devices.length,
                },
                tracks: trackIds.map((id) => {
                    const track = tracks.find((candidate) => candidate.id === id);
                    if (!track) {
                        throw new Error(`Missing fixture track ${id}`);
                    }
                    return {
                        name: track.name,
                        gain: track.gain,
                        pan: track.pan,
                        muted: track.muted,
                        automationMode: track.automationMode,
                        devices: track.devices.length,
                        sends: track.sends.length,
                        toMaster: track.outputId === master?.id,
                        clips: track.clips.map((clip) => {
                            if (!clip.audioBufferId) {
                                throw new Error('Fixture clip has no audio buffer identity');
                            }
                            const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                            if (!buffer) {
                                throw new Error('Fixture audio buffer is not ready');
                            }
                            return {
                                startBeat: clip.startBeat,
                                endBeat: clip.endBeat,
                                channels: buffer.numberOfChannels,
                                duration: buffer.duration,
                            };
                        }),
                    };
                }),
            };
        },
        { entry: ENTRY, subject: SUBJECT, dry: DRY }
    );
}

async function captureMaster(page: Page) {
    return page.evaluate(
        async ({ entry, subject, dry }) => {
            const { audio, transport }: typeof import('./persistedHydrationEntry') = await import(entry);
            const { left, right } = audio.getMasterStereoAnalysers();
            const context = left.context;
            if (context !== right.context) {
                throw new Error('Master stereo channels must share the live context');
            }

            function amplitude(samples: Float32Array, frequency: number): number {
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
            }

            return {
                frame: Math.floor(context.currentTime * context.sampleRate),
                beat: transport.playheadPositionRef.current,
                windowFrames: Math.max(left.fftSize, right.fftSize),
                playing: transport.transportStore.value?.isPlaying,
                interrupted: globalThis.liveTrackGainWitness?.interrupted ?? true,
                channels: [left, right].map((analyser) => {
                    const samples = new Float32Array(analyser.fftSize);
                    analyser.getFloatTimeDomainData(samples);
                    return { subject: amplitude(samples, subject), dry: amplitude(samples, dry) };
                }),
            };
        },
        { entry: ENTRY, subject: SUBJECT.frequency, dry: DRY.frequency }
    );
}

test('authored Gain steps attenuate subject stereo PCM during uninterrupted playback', async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);

    const fixture = await prepareFixture(page);
    expect(fixture.transport).toEqual({ tempo: 120, masterGain: 100, playing: false, looping: false, beat: 0 });
    expect(fixture.master).toEqual({ gain: 1, pan: 0, muted: false, devices: 0 });
    expect(fixture.tracks).toEqual(
        ['Gain subject', 'Dry reference'].map((name) => ({
            name,
            gain: 1,
            pan: 0,
            muted: false,
            automationMode: 'read',
            devices: 0,
            sends: 0,
            toMaster: true,
            clips: [{ startBeat: 0, endBeat: 48, channels: 2, duration: 24 }],
        }))
    );
    expect(fixture.laneCount).toBe(1);
    expect(fixture.lane).toMatchObject({
        enabled: true,
        trackId: fixture.subjectTrackId,
        parameterId: 'gain',
        minValue: 0,
        parameterName: 'Gain',
    });
    expect(fixture.lane?.points.map(({ beat, value, curve }) => ({ beat, value, curve }))).toEqual([
        { beat: 0, value: 1, curve: 'step' },
        { beat: 20, value: 0.25, curve: 'step' },
        { beat: 48, value: 0.25, curve: 'step' },
    ]);

    await page.getByRole('button', { name: 'Inline automation', exact: true }).click();
    const lane = page.locator(`[data-automation-lane-id="${fixture.laneId}"]`);
    await expect(lane).toBeVisible();
    await expect(lane).toHaveText('Gain');

    await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const witness: NonNullable<typeof globalThis.liveTrackGainWitness> = {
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
        globalThis.liveTrackGainWitness = witness;
    }, ENTRY);

    type Capture = Awaited<ReturnType<typeof captureMaster>>;
    const evidence: { phase: string; capture: Capture }[] = [];
    let previous: Capture | undefined;

    async function observe(phase: string, from: number, until: number): Promise<Capture> {
        let accepted: Capture | undefined;
        await expect
            .poll(
                async () => {
                    const capture = await captureMaster(page);
                    evidence.push({ phase, capture });
                    if (evidence.length > 80) {
                        evidence.shift();
                    }
                    if (!capture.playing || capture.interrupted || capture.beat > until) {
                        throw new Error(`Playback left the ${phase} observation window`);
                    }
                    const fresh =
                        !previous ||
                        (capture.frame > previous.frame + capture.windowFrames && capture.beat > previous.beat);
                    if (fresh && capture.beat >= from) {
                        accepted = capture;
                        previous = capture;
                        return true;
                    }
                    return false;
                },
                { timeout: 25_000, message: `${phase}: fresh PCM in the authored beat interval` }
            )
            .toBe(true);
        if (!accepted) {
            throw new Error('No accepted Master PCM capture');
        }
        return accepted;
    }

    try {
        await page.getByTestId('transport-play').click();
        await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Pause');
        const baseline = [];
        const stepped = [];
        for (let index = 0; index < 3; index += 1) {
            baseline.push(await observe('before Gain step', 3, 15));
        }
        for (let index = 0; index < 3; index += 1) {
            stepped.push(await observe('after Gain step', 24, 37));
        }
        for (let index = 0; index < baseline.length; index += 1) {
            const before = baseline[index];
            const after = stepped[index];
            for (const channel of [0, 1] as const) {
                expect(before.channels[channel].subject).toBeGreaterThan(SUBJECT.levels[channel] * 0.85);
                expect(before.channels[channel].subject).toBeLessThan(SUBJECT.levels[channel] * 1.15);
                expect(after.channels[channel].subject / before.channels[channel].subject).toBeGreaterThan(0.22);
                expect(after.channels[channel].subject / before.channels[channel].subject).toBeLessThan(0.28);
                for (const capture of [before, after]) {
                    expect(capture.channels[channel].dry).toBeGreaterThan(DRY.levels[channel] * 0.85);
                    expect(capture.channels[channel].dry).toBeLessThan(DRY.levels[channel] * 1.15);
                }
                expect(after.channels[channel].dry / before.channels[channel].dry).toBeGreaterThan(0.95);
                expect(after.channels[channel].dry / before.channels[channel].dry).toBeLessThan(1.05);
            }
        }
    } finally {
        try {
            await testInfo.attach('live-track-gain-master-pcm', {
                body: Buffer.from(JSON.stringify({ fixture, evidence }, null, 2)),
                contentType: 'application/json',
            });
        } finally {
            try {
                await page.getByTestId('transport-stop').click();
                await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
            } finally {
                await page.evaluate(() => {
                    globalThis.liveTrackGainWitness?.unsubscribe();
                    globalThis.liveTrackGainWitness = undefined;
                });
            }
        }
    }
});
