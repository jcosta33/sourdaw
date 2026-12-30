import { type Page } from '@playwright/test';

import { writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';

const BASE = 0.8;
const WINNER = 10 ** (-24 / 20);
const SURVIVOR = 10 ** (-12 / 20);
const DURATION = 48;
const SURVIVOR_ID = 'retirement-survivor';
const WINNER_ID = 'retirement-winner';

type Probe = {
    node: AudioWorkletNode;
    left: AnalyserNode;
    right: AnalyserNode;
    sink: GainNode;
    pcm: Float32Array;
    stamps: Int32Array;
    control: Int32Array;
    sampleRate: number;
    interrupted: boolean;
    started: boolean;
    unsubscribe: () => void;
};

declare global {
    var mixerRetirementProbe: Probe | undefined;
}

const processor = `
class MixerRetirementTap extends AudioWorkletProcessor {
    constructor({ processorOptions }) {
        super();
        this.pcm = processorOptions.pcm;
        this.stamps = processorOptions.stamps;
        this.control = processorOptions.control;
        this.clock = createWorkletFrameClock();
        this.count = 0;
        this.previousEnd = -1;
    }
    process(inputs, outputs) {
        const length = outputs[0][0].length;
        const start = advanceWorkletFrameClock(this.clock, currentFrame, length);
        if (this.previousEnd !== -1 && start !== this.previousEnd) {
            Atomics.store(this.control, 2, 1);
        }
        this.previousEnd = start + length;
        if (this.count + length > this.stamps.length) {
            Atomics.store(this.control, 3, 1);
            return true;
        }
        if (this.count === 0) {
            Atomics.store(this.control, 1, start);
        }
        for (let index = 0; index < length; index++) {
            const slot = this.count + index;
            this.pcm[2 * slot] = inputs[0]?.[0]?.[index] ?? 0;
            this.pcm[2 * slot + 1] = inputs[1]?.[0]?.[index] ?? 0;
            this.stamps[slot] = start + index + 1;
        }
        this.count += length;
        Atomics.store(this.control, 0, this.count);
        return true;
    }
}
registerProcessor('mixer-retirement-tap', MixerRetirementTap);
`;

function fixtureWav(rate: number, channel: number): Buffer {
    const channels = [new Float32Array(rate * DURATION), new Float32Array(rate * DURATION)];
    const period = channel === 0 ? 32 : 48;
    for (let frame = 0; frame < channels[channel].length; frame += 1) {
        channels[channel][frame] = frame % period < period / 2 ? 0.125 : -0.125;
    }
    return Buffer.from(writeWav({ sampleRate: rate, channels, format: 'pcm16' }));
}

async function importTrack(page: Page, index: number, rate: number): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    await page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track')).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(index);
    await tracks.getByText(`Audio ${index}`, { exact: true }).click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: `retirement-${index}.wav`,
        mimeType: 'audio/wav',
        buffer: fixtureWav(rate, index - 1),
    });
    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(index);
    const importedClip = clips.getByRole('option', { name: new RegExp(`^retirement-${index}, Audio ${index},`) });
    await expect(importedClip).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
}

async function prepareLanes(page: Page, rate: number): Promise<string[]> {
    const fixture = { base: BASE, survivorId: SURVIVOR_ID, winnerId: WINNER_ID, duration: DURATION, rate };
    return page.evaluate(async (input) => {
        const { base, survivorId, winnerId, duration, rate } = input;
        const { trackStore }: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        const { restoreAutomationLanes }: typeof import('../../src/modules/Automation/useCases') =
            await import('/src/modules/Automation/useCases/index.ts');
        const { getCachedAudioBuffer }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { transportStore }: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        if (transportStore.value?.isPlaying || transportStore.value?.isLooping) {
            throw new Error('The fixture requires stopped, non-looping transport');
        }
        const masterId = trackStore.value?.tracks.find((track) => track.kind === 'master')?.id;
        const tracks = ['Audio 1', 'Audio 2'].map((name) => {
            const track = trackStore.value?.tracks.find((candidate) => candidate.name === name);
            if (!track) {
                throw new Error(`Missing ${name}`);
            }
            if (track.clips.length !== 1) {
                throw new Error(`Incomplete stereo fixture on ${name}`);
            }
            const clip = track.clips[0];
            const buffer = clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : undefined;
            if (
                !buffer ||
                buffer.sampleRate !== rate ||
                buffer.numberOfChannels !== 2 ||
                buffer.length !== rate * duration ||
                clip.startBeat !== 0
            ) {
                throw new Error(`Incomplete stereo fixture on ${name}`);
            }
            if (
                track.pan !== 0 ||
                track.muted ||
                track.devices.length > 0 ||
                track.sends.length > 0 ||
                !masterId ||
                track.outputId !== masterId
            ) {
                throw new Error(`Unexpected signal processing on ${name}`);
            }
            return track;
        });
        for (const track of tracks) {
            await executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: track.id, gain: base, expectedGain: track.gain },
            });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: track.id, mode: 'read' } });
        }
        restoreAutomationLanes(
            [
                { id: survivorId, value: -12 },
                { id: winnerId, value: -24 },
            ].map(({ id, value }) => ({
                id,
                trackId: tracks[0].id,
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [
                    { id: `${id}-start`, beat: 0, value, curve: 'linear', tension: 0 },
                    { id: `${id}-end`, beat: 256, value, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: -60,
                maxValue: 6,
            }))
        );
        return tracks.map((track) => track.id);
    }, fixture);
}

async function attachProbe(page: Page): Promise<void> {
    await page.evaluate(async (source) => {
        const { getMasterStereoAnalysers }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { transportStore }: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const { left, right } = getMasterStereoAnalysers();
        const context = left.context;
        if (context !== right.context) {
            throw new Error('Master channels must share the live app context');
        }
        const capacity = Math.ceil(context.sampleRate * 30);
        const pcm = new Float32Array(new SharedArrayBuffer(capacity * 2 * Float32Array.BYTES_PER_ELEMENT));
        const stamps = new Int32Array(new SharedArrayBuffer(capacity * Int32Array.BYTES_PER_ELEMENT));
        const control = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
        const clockUrl = new URL('/src/infra/audioWorklet/workletFrameClock.ts', location.href).href;
        const module = `import { advanceWorkletFrameClock, createWorkletFrameClock } from ${JSON.stringify(clockUrl)};\n${source}`;
        const url = URL.createObjectURL(new Blob([module], { type: 'text/javascript' }));
        try {
            await context.audioWorklet.addModule(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        const node = new AudioWorkletNode(context, 'mixer-retirement-tap', {
            numberOfInputs: 2,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: { pcm, stamps, control },
        });
        const sink = context.createGain();
        sink.gain.value = 0;
        node.connect(sink).connect(context.destination);
        left.connect(node, 0, 0);
        right.connect(node, 0, 1);
        const probe: Probe = {
            node,
            left,
            right,
            sink,
            pcm,
            stamps,
            control,
            sampleRate: context.sampleRate,
            started: false,
            interrupted: false,
            unsubscribe: () => undefined,
        };
        probe.unsubscribe = transportStore.subscribe((state) => {
            if (state?.isPlaying) {
                probe.started = true;
            } else if (probe.started) {
                probe.interrupted = true;
            }
        });
        globalThis.mixerRetirementProbe = probe;
    }, processor);
}

async function readWindow(page: Page, from: number, until?: number) {
    const interval = { from, until };
    return page.evaluate(async ({ from, until }) => {
        const probe = globalThis.mixerRetirementProbe;
        if (!probe) {
            throw new Error('Missing continuous PCM observer');
        }
        const { playheadPositionRef, transportStore }: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const count = Atomics.load(probe.control, 0);
        const first = Atomics.load(probe.control, 1);
        const frontier = first + count;
        const end = until ?? frontier;
        const start = from;
        if (start < first || end > frontier || end <= start) {
            throw new Error('PCM interval has not been captured');
        }
        let minimumRatio = Infinity;
        let maximumRatio = 0;
        let minimumReference = Infinity;
        let maximumReference = 0;
        let referenceChanges = 0;
        let previousReference = 0;
        let previousChange: number | undefined;
        let referencePeriodError = 0;
        for (let frame = start; frame < end; frame += 1) {
            const slot = frame - first;
            if (probe.stamps[slot] !== frame + 1) {
                throw new Error(`Missing PCM at frame ${frame}`);
            }
            const subject = Math.abs(probe.pcm[slot * 2]);
            const reference = Math.abs(probe.pcm[slot * 2 + 1]);
            if (!Number.isFinite(subject) || !Number.isFinite(reference) || reference < 0.005) {
                throw new Error(`Invalid signal fixture at frame ${frame}`);
            }
            const ratio = subject / reference;
            minimumRatio = Math.min(minimumRatio, ratio);
            maximumRatio = Math.max(maximumRatio, ratio);
            minimumReference = Math.min(minimumReference, reference);
            maximumReference = Math.max(maximumReference, reference);
            if (probe.pcm[slot * 2 + 1] * previousReference < 0) {
                referenceChanges += 1;
                if (previousChange !== undefined) {
                    referencePeriodError = Math.max(referencePeriodError, Math.abs(frame - previousChange - 24));
                }
                previousChange = frame;
            }
            previousReference = probe.pcm[slot * 2 + 1];
        }
        return {
            from: start,
            until: end,
            frontier,
            frames: end - start,
            minimumRatio,
            maximumRatio,
            minimumReference,
            maximumReference,
            referenceChanges,
            referencePeriodError,
            gap: Atomics.load(probe.control, 2),
            overflow: Atomics.load(probe.control, 3),
            playing: transportStore.value?.isPlaying,
            beat: playheadPositionRef.current,
            interrupted: probe.interrupted,
        };
    }, interval);
}

test('rolling Gain retirement keeps survivor PCM below the stored base', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const rate = await page.evaluate(async () => {
        const { getAudioContext }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        return getAudioContext().sampleRate;
    });
    await importTrack(page, 1, rate);
    await importTrack(page, 2, rate);
    const trackIds = await prepareLanes(page, rate);
    await attachProbe(page);
    const evidence: Awaited<ReturnType<typeof readWindow>>[] = [];

    async function frontier(): Promise<number> {
        return page.evaluate(() => {
            const probe = globalThis.mixerRetirementProbe;
            if (!probe) {
                throw new Error('Missing PCM observer');
            }
            return Atomics.load(probe.control, 1) + Atomics.load(probe.control, 0);
        });
    }

    async function observe(from: number, gain: number) {
        await expect.poll(frontier, { timeout: 8_000 }).toBeGreaterThan(from + rate / 2);
        const end = await frontier();
        const settled = await readWindow(page, end - Math.round(rate / 20), end);
        evidence.push(settled);
        expect(settled).toMatchObject({
            playing: true,
            interrupted: false,
            gap: 0,
            overflow: 0,
            referencePeriodError: 0,
        });
        expect(settled.referenceChanges).toBeGreaterThan(10);
        expect(settled.minimumRatio).toBeGreaterThan((gain / BASE) * 0.97);
        expect(settled.maximumRatio).toBeLessThan((gain / BASE) * 1.03);
        return settled;
    }

    async function retire(laneId: string) {
        return page.evaluate(async (id) => {
            const probe = globalThis.mixerRetirementProbe;
            if (!probe) {
                throw new Error('Missing PCM observer');
            }
            const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
                await import('/src/modules/Command/useCases/index.ts');
            const { automationStore }: typeof import('../../src/modules/Automation/stores') =
                await import('/src/modules/Automation/stores/index.ts');
            const lanes = () => automationStore.value?.lanes.map((lane) => ({ id: lane.id, enabled: lane.enabled }));
            const before = lanes();
            const anchor = Math.floor(probe.left.context.currentTime * probe.sampleRate);
            await executeAppAction({
                type: 'setAutomationLaneEnabled',
                payload: { laneId: id, enabled: false, expectedEnabled: true },
            });
            return { anchor, before, after: lanes() };
        }, laneId);
    }

    try {
        await page.getByTestId('transport-play').click();
        await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Pause');
        const winning = await observe(await frontier(), WINNER);
        const firstRetirement = await retire(WINNER_ID);
        expect(firstRetirement.before).toEqual([
            { id: SURVIVOR_ID, enabled: true },
            { id: WINNER_ID, enabled: true },
        ]);
        expect(firstRetirement.after).toEqual([
            { id: SURVIVOR_ID, enabled: true },
            { id: WINNER_ID, enabled: false },
        ]);
        const surviving = await observe(firstRetirement.anchor, SURVIVOR);
        const transition = await readWindow(page, firstRetirement.anchor, surviving.until);
        evidence.push(transition);
        expect(transition.from).toBe(firstRetirement.anchor);
        expect(transition).toMatchObject({
            playing: true,
            interrupted: false,
            gap: 0,
            overflow: 0,
            referencePeriodError: 0,
        });
        expect(transition.maximumRatio).toBeLessThan((SURVIVOR / BASE) * 1.04);
        expect(transition.minimumRatio).toBeGreaterThan((WINNER / BASE) * 0.95);
        expect(transition.minimumReference).toBeGreaterThan(winning.minimumReference * 0.97);
        expect(transition.maximumReference).toBeLessThan(winning.maximumReference * 1.03);
        expect(surviving.beat).toBeGreaterThan(winning.beat);

        const finalRetirement = await retire(SURVIVOR_ID);
        expect(finalRetirement.before).toEqual(firstRetirement.after);
        expect(finalRetirement.after).toEqual([
            { id: SURVIVOR_ID, enabled: false },
            { id: WINNER_ID, enabled: false },
        ]);
        const restored = await observe(finalRetirement.anchor, BASE);
        const finalTransition = await readWindow(page, finalRetirement.anchor, restored.until);
        evidence.push(finalTransition);
        expect(finalTransition).toMatchObject({
            playing: true,
            interrupted: false,
            gap: 0,
            overflow: 0,
            referencePeriodError: 0,
        });
        expect(finalTransition.minimumReference).toBeGreaterThan(winning.minimumReference * 0.97);
        expect(finalTransition.maximumReference).toBeLessThan(winning.maximumReference * 1.03);
        expect(finalTransition.minimumRatio).toBeGreaterThan((SURVIVOR / BASE) * 0.95);
        expect(finalTransition.maximumRatio).toBeLessThan(1.04);
        expect(restored.beat).toBeGreaterThan(surviving.beat);
        expect(restored.minimumReference).toBeGreaterThan(winning.minimumReference * 0.97);
        expect(restored.maximumReference).toBeLessThan(winning.maximumReference * 1.03);
        const state = await page.evaluate(async (ids) => {
            const { trackStore }: typeof import('../../src/modules/Arrangement/stores') =
                await import('/src/modules/Arrangement/stores/index.ts');
            const { automationStore }: typeof import('../../src/modules/Automation/stores') =
                await import('/src/modules/Automation/stores/index.ts');
            return {
                gains: ids.map((id) => trackStore.value?.tracks.find((track) => track.id === id)?.gain),
                lanes: automationStore.value?.lanes.map((lane) => ({ id: lane.id, enabled: lane.enabled })),
            };
        }, trackIds);
        expect(state.gains).toEqual([BASE, BASE]);
        expect(state.lanes).toEqual([
            { id: SURVIVOR_ID, enabled: false },
            { id: WINNER_ID, enabled: false },
        ]);
    } finally {
        try {
            await testInfo.attach('continuous-mixer-retirement-pcm', {
                body: Buffer.from(
                    JSON.stringify({ rate, base: BASE, winner: WINNER, survivor: SURVIVOR, evidence }, null, 2)
                ),
                contentType: 'application/json',
            });
        } finally {
            try {
                await page.evaluate(() => {
                    const probe = globalThis.mixerRetirementProbe;
                    if (probe) {
                        probe.unsubscribe();
                        probe.left.disconnect(probe.node);
                        probe.right.disconnect(probe.node);
                        probe.node.disconnect();
                        probe.sink.disconnect();
                        globalThis.mixerRetirementProbe = undefined;
                    }
                });
            } finally {
                await page.getByTestId('transport-stop').click();
                await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
            }
        }
    }
});
