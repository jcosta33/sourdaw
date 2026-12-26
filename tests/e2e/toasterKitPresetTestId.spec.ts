import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

async function readToasterProject(page: Page, selection: { trackId?: string; excludeTrackId?: string } = {}) {
    return page.evaluate(
        async ({ entryPath, trackId, excludeTrackId }) => {
            const { arrangement, automation, command, crdt, project }: typeof import('./persistedHydrationEntry') =
                await import(entryPath);
            type Tracks = NonNullable<typeof arrangement.trackStore.value>;
            const root = crdt.getCrdtDoc<{ tracks: Tracks }>('root');
            const projected = arrangement.trackStore.value;
            const track = projected?.tracks.find(
                (candidate) =>
                    (trackId === undefined ? candidate.id !== excludeTrackId : candidate.id === trackId) &&
                    candidate.devices.some((device) => device.type === 'toaster')
            );
            const device = track?.devices.find((candidate) => candidate.type === 'toaster');
            const raw = root?.tracks.tracks
                .find((candidate) => candidate.id === track?.id)
                ?.devices.find((candidate) => candidate.id === device?.id);
            const projectId = project.projectStore.value?.projectId;
            if (!root || !track || !device || !raw || !projectId || project.projectStore.value?.loading) {
                return null;
            }
            const history = command.captureUndoHistory();
            const latest = history.past.at(-1);
            return {
                projectId,
                trackId: track.id,
                trackName: track.name,
                deviceId: device.id,
                projectedHasChunk: Object.hasOwn(device, 'deviceState'),
                rawHasChunk: Object.hasOwn(raw, 'deviceState'),
                projected: device,
                raw,
                otherRows: root.tracks.tracks.filter((candidate) => candidate.id !== track.id),
                automation: automation.automationStore.value ?? null,
                history: {
                    count: history.past.length,
                    latestType: latest?.kind === 'action' ? latest.action.type : null,
                    latestGroupId: latest?.groupId,
                },
            };
        },
        { entryPath: ENTRY, ...selection }
    );
}

async function requireToasterProject(page: Page, selection?: { trackId?: string; excludeTrackId?: string }) {
    const snapshot = await readToasterProject(page, selection);
    if (!snapshot) {
        throw new Error('The installed Toaster must exist in both project views');
    }
    return snapshot;
}

async function readSavedToasterDevices(
    page: Page,
    { projectId, trackId, deviceId }: { projectId: string; trackId: string; deviceId: string }
) {
    return page.evaluate(
        async ({ entryPath, projectId, trackId, deviceId }) => {
            const { arrangement, crdt }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            type Tracks = NonNullable<typeof arrangement.trackStore.value>;
            const root = await navigator.storage.getDirectory();
            const chosen = await root.getDirectoryHandle('chosen-project-directory');
            const projects = await chosen.getDirectoryHandle('projects');
            const directory = await projects.getDirectoryHandle(projectId);
            const files = [];
            for await (const [name, handle] of directory as AsyncIterable<
                [string, FileSystemDirectoryHandle | FileSystemFileHandle]
            >) {
                if (name.endsWith('.sdaw') && 'getFile' in handle) {
                    const file = await handle.getFile();
                    const decoded = await crdt.prepareExternalProjectDocument(
                        new Uint8Array(await file.arrayBuffer()),
                        projectId
                    );
                    const tracks = decoded.rootMediaSlots.tracks as Tracks;
                    files.push({
                        header: await file.slice(0, 4).text(),
                        device:
                            tracks.tracks
                                .find((track) => track.id === trackId)
                                ?.devices.find((device) => device.id === deviceId) ?? null,
                    });
                }
            }
            return files;
        },
        { entryPath: ENTRY, projectId, trackId, deviceId }
    );
}

// Older projects could persist a Toaster before it had any device-state chunk.
async function restoreLegacyAbsentToasterState(page: Page, trackId: string, deviceId: string): Promise<void> {
    await page.evaluate(
        async ({ entryPath, trackId, deviceId }) => {
            const { arrangement, command }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const device = track?.devices.find((candidate) => candidate.id === deviceId);
            if (!track || !device?.deviceState) {
                throw new Error('The legacy fixture must target a new Toaster with its authored state');
            }
            await command.executeAppAction(
                {
                    type: 'setToasterFactoryKit',
                    payload: {
                        trackId,
                        deviceId,
                        deviceIds: track.devices.map((candidate) => candidate.id),
                        label: 'Load legacy Toaster test fixture',
                        before: device.deviceState,
                        after: null,
                    },
                },
                { skipUndo: true }
            );
        },
        { entryPath: ENTRY, trackId, deviceId }
    );
    await expect
        .poll(async () => {
            const { rawHasChunk, projectedHasChunk } = await requireToasterProject(page, { trackId });
            return { rawHasChunk, projectedHasChunk };
        })
        .toEqual({ rawHasChunk: false, projectedHasChunk: false });
}

declare global {
    var toasterAudioProbe:
        { node: AudioNode; input: AudioNode; worklet: AudioNode; analyser: AnalyserNode } | undefined;
    var toasterPadAudition:
        | {
              result: Promise<{
                  forwardedSlots: number[];
                  peak: number;
                  attackSlope: number | null;
                  firstTenMsEnergyShare: number | null;
                  baselinePeak: number;
                  sampleRate: number;
                  childStripAvailable: boolean;
              }>;
              cleanup: () => void;
          }
        | undefined;
}

async function readToasterRuntime(page: Page, deviceId: string) {
    return page.evaluate(
        async ({ entryPath, deviceId }) => {
            const { arrangement, toaster }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const state = toaster.toasterStore.value?.[deviceId];
            if (!state) {
                throw new Error('Mounted Toaster state is unavailable');
            }
            return { state, selectedTrackId: arrangement.trackStore.value?.selectedTrackId };
        },
        { entryPath: ENTRY, deviceId }
    );
}

async function sampleToasterAudio(page: Page, trackId: string, deviceId: string) {
    return page.evaluate(
        async ({ entryPath, trackId, deviceId }) => {
            const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const device = audio
                .getTrackStrip(trackId)
                ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
            if (!device?.toasterControls?.ready) {
                throw new Error('Toaster worklet is not ready');
            }
            const worklet = device.nodes.find((node) => node instanceof AudioWorkletNode);
            if (!worklet) {
                throw new Error('Mounted Toaster worklet is unavailable');
            }
            const padIndex = 1;
            const tracks = arrangement.trackStore.value?.tracks ?? [];
            const child = tracks.find((track) => {
                const binding = audio.resolveToasterPadBinding(tracks, track.id);
                return binding?.toasterParentTrackId === trackId && binding.padIndex === padIndex;
            });
            const input = child && audio.getTrackStrip(child.id)?.preFaderTap;
            if (!input) {
                throw new Error(`Routed Toaster pad ${padIndex} input is unavailable for track ${trackId}`);
            }
            const context = device.outputNode.context;
            if (!(context instanceof AudioContext) || input.context !== context) {
                throw new TypeError('Toaster and its routed pad input must share a live AudioContext');
            }
            if (!window.toasterAudioProbe) {
                // The bound child receives the pad dry signal after Toaster's
                // Master. The generator's main outlet retains the wet return.
                const analyser = context.createAnalyser();
                analyser.fftSize = 2048;
                input.connect(analyser);
                window.toasterAudioProbe = { node: device.outputNode, input, worklet, analyser };
            }
            const probe = window.toasterAudioProbe;
            if (probe.node !== device.outputNode || probe.input !== input || probe.worklet !== worklet) {
                throw new Error('The mounted Toaster runtime changed');
            }
            if (context.state !== 'running') {
                await context.resume();
            }
            const settled = context.currentTime + 0.25;
            while (context.currentTime < settled) {
                await new Promise(requestAnimationFrame);
            }
            device.toasterControls.noteOn(padIndex, 1);
            const samples = new Float32Array(probe.analyser.fftSize);
            const end = context.currentTime + 0.5;
            let peak = 0;
            while (context.currentTime < end) {
                await new Promise(requestAnimationFrame);
                probe.analyser.getFloatTimeDomainData(samples);
                for (const sample of samples) {
                    peak = Math.max(peak, Math.abs(sample));
                }
            }
            device.toasterControls.noteOff(padIndex);
            return peak;
        },
        { entryPath: ENTRY, trackId, deviceId }
    );
}

async function auditionPad(
    page: Page,
    target: Awaited<ReturnType<typeof requireToasterProject>>,
    pad: { index: number; label: string; attackSlopeRange: readonly [number, number] }
) {
    const padTrack = target.otherRows
        .filter((track) => track.parentId === target.trackId && track.outputId === target.trackId)
        .at(pad.index);
    if (!padTrack) {
        throw new Error('The Toaster pad must have its own routed track');
    }
    const probeTarget = {
        entryPath: ENTRY,
        trackId: target.trackId,
        deviceId: target.deviceId,
        padTrackId: padTrack.id,
    };
    await expect
        .poll(() =>
            page.evaluate(async ({ entryPath, trackId, deviceId, padTrackId }) => {
                const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const device = audio.getTrackStrip(trackId)?.deviceNodes.find((node) => node.deviceId === deviceId);
                return device?.toasterControls?.ready === true && audio.getTrackStrip(padTrackId) !== undefined;
            }, probeTarget)
        )
        .toBe(true);
    const trigger = page.getByTestId(`toaster-pad-${pad.index}`);
    await expect(trigger).toHaveAccessibleName(`Trigger ${pad.label}`);
    const witness = await captureToasterPadAudition(trigger, page, probeTarget);
    expect(witness?.forwardedSlots, `${pad.label} forwarded slots at Main peak ${String(witness?.peak)}`).toEqual([
        pad.index,
    ]);
    expect(witness?.childStripAvailable, `${pad.label} routed child at Main capture`).toBe(true);
    expect(witness?.baselinePeak, pad.label).toBeLessThan(0.001);
    expect(witness?.peak, pad.label).toBeGreaterThan(0.005);
    expect(witness?.peak, pad.label).toBeLessThan(0.5);
    const [minimumSlope, maximumSlope] = pad.attackSlopeRange;
    const attack = `${pad.label} Main attack slope at forwarded slot ${String(witness?.forwardedSlots)} and peak ${String(witness?.peak)}`;
    expect(witness?.attackSlope, attack).toBeGreaterThan(minimumSlope);
    expect(witness?.attackSlope, attack).toBeLessThan(maximumSlope);
    // The real FM Tick puts about 51% of its attack energy in the first 10 ms.
    // The projected shaker substitution puts at least 75% there across rates.
    expect
        .soft(
            witness?.firstTenMsEnergyShare,
            `${pad.label} Main first 10 ms energy share at ${String(witness?.sampleRate)} Hz and slot ${pad.index}`
        )
        .toBeLessThan(0.63);
    return { ...witness, padTrackId: padTrack.id, padIndex: pad.index };
}

async function captureToasterPadAudition(
    trigger: Locator,
    page: Page,
    target: { entryPath: string; trackId: string; deviceId: string; padTrackId: string }
) {
    try {
        await trigger.evaluate(async (button, { entryPath, trackId, deviceId, padTrackId }) => {
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const device = audio
                .getTrackStrip(trackId)
                ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
            // Main is the final mix of the settled child dry route and the kit returns.
            const output = audio.getMasterAnalyser();
            if (
                !device?.toasterControls?.ready ||
                !device.nodes.some((node) => node instanceof AudioWorkletNode) ||
                !(output.context instanceof AudioContext)
            ) {
                throw new Error('Toaster audition requires a live worklet');
            }
            const context = output.context;
            await context.resume();
            const analyser = context.createAnalyser();
            analyser.fftSize = 8192;
            const samples = new Float32Array(analyser.fftSize);
            const readPeak = (node: AnalyserNode) => {
                node.getFloatTimeDomainData(samples);
                let peak = 0;
                for (const sample of samples) {
                    peak = Math.max(peak, Math.abs(sample));
                }
                return peak;
            };
            // Read one contiguous window with 3 ms of quiet before the onset
            // and 30 ms of attack. Normalizing by signal energy cancels route gain.
            const attackFrames = Math.ceil(context.sampleRate * 0.03);
            const leadFrames = Math.ceil(context.sampleRate * 0.003);
            const firstTenMsFrames = Math.ceil(context.sampleRate * 0.01);
            const attackForWindow = (windowPeak: number) => {
                if (windowPeak <= 0.005) {
                    return null;
                }
                const onset = samples.findIndex((sample) => Math.abs(sample) >= windowPeak * 0.05);
                if (onset < leadFrames || onset + attackFrames > samples.length) {
                    return null;
                }

                let signalEnergy = 0;
                let differenceEnergy = 0;
                let firstTenMsEnergy = 0;
                let previous = samples[onset - 1];
                const attack = samples.subarray(onset, onset + attackFrames);
                for (const [frame, sample] of attack.entries()) {
                    const energy = sample * sample;
                    signalEnergy += energy;
                    differenceEnergy += (sample - previous) ** 2;
                    if (frame < firstTenMsFrames) {
                        firstTenMsEnergy += energy;
                    }
                    previous = sample;
                }
                return {
                    // Scale the adjacent-sample slope to a 48 kHz time step.
                    slope: Math.sqrt(differenceEnergy / signalEnergy) * (context.sampleRate / 48_000),
                    firstTenMsEnergyShare: firstTenMsEnergy / signalEnergy,
                };
            };
            const baselinePeak = readPeak(output);
            const controls = device.toasterControls;
            const originalNoteOn = controls.noteOn;
            const forwardedSlots: number[] = [];
            function observeNoteOn(this: typeof controls, ...args: Parameters<typeof originalNoteOn>) {
                forwardedSlots.push(args[0]);
                originalNoteOn.apply(this, args);
            }

            const clickListener = new AbortController();
            let frameRequest = 0;
            output.connect(analyser);
            window.toasterPadAudition = {
                result: new Promise((resolve) => {
                    button.addEventListener(
                        'click',
                        () => {
                            const end = context.currentTime + 0.75;
                            let peak = 0;
                            let attack: ReturnType<typeof attackForWindow> = null;
                            const measure = () => {
                                const windowPeak = readPeak(analyser);
                                peak = Math.max(peak, windowPeak);
                                attack ??= attackForWindow(windowPeak);
                                if (context.currentTime < end) {
                                    frameRequest = requestAnimationFrame(measure);
                                } else {
                                    resolve({
                                        forwardedSlots: [...forwardedSlots],
                                        peak,
                                        attackSlope: attack?.slope ?? null,
                                        firstTenMsEnergyShare: attack?.firstTenMsEnergyShare ?? null,
                                        baselinePeak,
                                        sampleRate: context.sampleRate,
                                        childStripAvailable: audio.getTrackStrip(padTrackId) !== undefined,
                                    });
                                }
                            };
                            measure();
                        },
                        { once: true, signal: clickListener.signal }
                    );
                }),
                cleanup() {
                    clickListener.abort();
                    cancelAnimationFrame(frameRequest);
                    if (controls.noteOn === observeNoteOn) {
                        controls.noteOn = originalNoteOn;
                    }
                    output.disconnect(analyser);
                },
            };
            controls.noteOn = observeNoteOn;
        }, target);
        await trigger.click();
        return await page.evaluate(() => window.toasterPadAudition?.result);
    } finally {
        await page.evaluate(() => {
            window.toasterPadAudition?.cleanup();
            window.toasterPadAudition = undefined;
        });
    }
}

declare global {
    var toasterFolderAudioProbe: { node: AudioNode; worklet: AudioNode; analyser: AnalyserNode } | undefined;
}

async function measureToasterFolderAudio(page: Page, trackId: string, deviceId: string, pad: number, velocity: number) {
    return page.evaluate(
        async ({ entryPath, trackId, deviceId, pad, velocity }) => {
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const strip = audio.getTrackStrip(trackId);
            const device = strip?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
            if (!strip || !device?.toasterControls?.ready) {
                throw new Error('Toaster worklet is not ready');
            }
            const worklet = device.nodes.find((node) => node instanceof AudioWorkletNode);
            if (!worklet) {
                throw new Error('Mounted Toaster worklet is unavailable');
            }
            // A restored pad route takes the dry signal out of the device's
            // effect mix. The folder strip receives both paths.
            const source = strip.panNode;
            if (!window.toasterFolderAudioProbe) {
                const analyser = source.context.createAnalyser();
                analyser.fftSize = 2048;
                analyser.smoothingTimeConstant = 0;
                source.connect(analyser);
                window.toasterFolderAudioProbe = { node: source, worklet, analyser };
            }
            const probe = window.toasterFolderAudioProbe;
            if (probe.node !== source || probe.worklet !== worklet) {
                throw new Error('The mounted Toaster runtime changed');
            }
            const context = source.context;
            if (!(context instanceof AudioContext)) {
                throw new TypeError('Toaster is not using a live AudioContext');
            }
            if (context.state !== 'running') {
                await context.resume();
            }
            const settled = context.currentTime + 0.25;
            while (context.currentTime < settled) {
                await new Promise(requestAnimationFrame);
            }
            const samples = new Float32Array(probe.analyser.fftSize);
            const spectrum = new Float32Array(probe.analyser.frequencyBinCount);
            const readPeak = () => {
                probe.analyser.getFloatTimeDomainData(samples);
                return samples.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
            };
            const precedingPeak = readPeak();
            device.toasterControls.noteOn(pad, velocity);

            const binHz = context.sampleRate / probe.analyser.fftSize;
            const end = context.currentTime + 0.5;
            let peak = 0;
            let centroidHz = 0;
            while (context.currentTime < end) {
                await new Promise(requestAnimationFrame);
                const currentPeak = readPeak();
                if (currentPeak <= peak) {
                    continue;
                }
                peak = currentPeak;
                probe.analyser.getFloatFrequencyData(spectrum);
                let power = 0;
                let weighted = 0;
                for (let bin = 1; bin < spectrum.length && bin * binHz < 18000; bin++) {
                    const binPower = 10 ** (spectrum[bin] / 10);
                    power += binPower;
                    weighted += binPower * bin * binHz;
                }
                centroidHz = power > 0 ? weighted / power : 0;
            }
            device.toasterControls.noteOff(pad);
            return { peak, precedingPeak, centroidHz, sampleRate: context.sampleRate };
        },
        { entryPath: ENTRY, trackId, deviceId, pad, velocity }
    );
}

type PadHit = { peak: number; earlyShare: number; lateShare: number };

declare global {
    var toasterPadPcmTap: Promise<PadHit> | undefined;
}

async function captureToasterPadHit(
    page: Page,
    trackId: string,
    deviceId: string,
    pad: number,
    label: string
): Promise<PadHit> {
    await expect
        .poll(async () =>
            page.evaluate(
                async ({ entryPath, trackId, deviceId }) => {
                    const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                    return audio.getTrackStrip(trackId)?.deviceNodes.find((node) => node.deviceId === deviceId)
                        ?.toasterControls?.ready;
                },
                { entryPath: ENTRY, trackId, deviceId }
            )
        )
        .toBe(true);
    await page.evaluate(
        async ({ entryPath, trackId, deviceId, pad }) => {
            const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const output = audio
                .getTrackStrip(trackId)
                ?.deviceNodes.find((node) => node.deviceId === deviceId)
                ?.nodes.find((node) => node instanceof AudioWorkletNode);
            const context = output?.context;
            if (!(output instanceof AudioWorkletNode) || !(context instanceof AudioContext)) {
                throw new TypeError('Mounted Toaster must render into the live AudioContext');
            }
            if (window.toasterPadPcmTap) {
                throw new Error('The previous Toaster PCM tap is still connected');
            }
            await context.resume();
            const processorName = `toaster-hit-${crypto.randomUUID()}`;
            const moduleUrl = URL.createObjectURL(
                new Blob(
                    [
                        `
                class ToasterHitTap extends AudioWorkletProcessor {
                    frames = 0;
                    peak = 0;
                    energy = 0;
                    early = 0;
                    late = 0;
                    process(inputs) {
                        const samples = inputs[0][0];
                        if (!samples) return true;
                        for (const sample of samples) {
                            if (!this.frames && Math.abs(sample) < 0.00001) continue;
                            this.peak = Math.max(this.peak, Math.abs(sample));
                            this.energy += sample * sample;
                            if (this.frames < sampleRate * 0.01) this.early += sample * sample;
                            if (this.frames >= sampleRate * 0.1) this.late += sample * sample;
                            this.frames++;
                            if (this.frames >= sampleRate * 0.35) {
                                this.port.postMessage({
                                    peak: this.peak,
                                    earlyShare: this.early / this.energy,
                                    lateShare: this.late / this.energy,
                                });
                                return false;
                            }
                        }
                        return true;
                    }
                }
                registerProcessor('${processorName}', ToasterHitTap);
            `,
                    ],
                    { type: 'application/javascript' }
                )
            );
            try {
                await context.audioWorklet.addModule(moduleUrl);
            } finally {
                URL.revokeObjectURL(moduleUrl);
            }
            const tap = new AudioWorkletNode(context, processorName, { outputChannelCount: [1] });
            window.toasterPadPcmTap = new Promise<PadHit>((resolve) => {
                tap.port.onmessage = ({ data }: MessageEvent<PadHit>) => {
                    output.disconnect(tap);
                    tap.disconnect();
                    tap.port.close();
                    resolve(data);
                };
            });
            // The test worklet leaves its output buffer silent.
            output.connect(tap, pad + 1, 0);
            tap.connect(context.destination);
        },
        { entryPath: ENTRY, trackId, deviceId, pad }
    );
    await page.getByRole('button', { name: `Trigger ${label}`, exact: true }).click();
    return page.evaluate(async () => {
        const tap = window.toasterPadPcmTap;
        if (!tap) {
            throw new Error('The Toaster PCM tap was not installed');
        }
        const hit = await tap;
        window.toasterPadPcmTap = undefined;
        return hit;
    });
}

// A silent monitor captures the mounted device's actual stereo output on the render clock.
const toasterDelayMonitorSource = `
class ToasterDelayMonitor extends AudioWorkletProcessor {
    constructor({ processorOptions: { start, length } }) {
        super();
        this.start = start;
        this.left = new Float32Array(length);
        this.right = new Float32Array(length);
    }

    process([[left, right]]) {
        if (!left || !right) return true;
        const offset = currentFrame - this.start;
        for (let i = Math.max(0, -offset); i < left.length && offset + i < this.left.length; i++) {
            this.left[offset + i] = left[i];
            this.right[offset + i] = right[i];
        }
        if (offset + left.length < this.left.length) return true;
        this.port.postMessage([this.left, this.right], [this.left.buffer, this.right.buffer]);
        return false;
    }
}
registerProcessor('toaster-delay-monitor', ToasterDelayMonitor);
`;

async function captureReopenedToasterDelay(
    page: Page,
    target: { trackId: string; deviceId: string; pad: number; delayTime: number }
) {
    return page.evaluate(
        async ({ entryPath, trackId, deviceId, pad, delayTime, source }) => {
            const { audio, toaster }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            const device = audio
                .getTrackStrip(trackId)
                ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
            const controls = device?.toasterControls;
            const savedPad = toaster.toasterStore.value?.[deviceId]?.kit.pads[pad];
            if (!device || !controls?.ready || !savedPad) {
                throw new Error('The reopened Toaster pad and live worklet must be present for PCM capture');
            }
            const { outputNode } = device;
            const context = outputNode.context;
            if (!(context instanceof AudioContext)) {
                throw new TypeError('Expected the reopened Toaster to use a live AudioContext');
            }
            await context.resume();
            const moduleUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(moduleUrl);
            } finally {
                URL.revokeObjectURL(moduleUrl);
            }

            const hitFrame = Math.ceil((context.currentTime + 0.35) * context.sampleRate);
            const leadFrames = 512;
            const delayFrames = Math.round((delayTime / 1000) * context.sampleRate);
            const start = hitFrame - leadFrames;
            const tap = leadFrames + delayFrames;
            const tolerance = 128;
            const monitor = new AudioWorkletNode(context, 'toaster-delay-monitor', {
                outputChannelCount: [2],
                channelCount: 2,
                channelCountMode: 'explicit',
                processorOptions: { start, length: tap + 2048 },
            });
            const capture = Promise.withResolvers<[Float32Array, Float32Array]>();
            const deadline = window.setTimeout(() => capture.reject(new Error('Toaster PCM monitor timed out')), 8000);
            monitor.port.onmessage = ({ data }: MessageEvent<[Float32Array, Float32Array]>) => capture.resolve(data);
            monitor.onprocessorerror = () => capture.reject(new Error('Toaster PCM monitor failed'));
            outputNode.connect(monitor);
            monitor.connect(context.destination);

            // The parent output now carries only the delay return. Neither write changes the saved delay settings.
            controls.setPadDryRouted(pad, true);
            controls.setPadParam(pad, 'send_reverb', 0);
            try {
                controls.noteOn(pad, 100, 60, hitFrame);
                const channels = await capture.promise;
                return {
                    sampleRate: context.sampleRate,
                    delayFrames,
                    tolerance,
                    channels: channels.map((pcm) => {
                        let earlyPeak = 0;
                        let echoPeak = 0;
                        for (let frame = 0; frame < pcm.length; frame++) {
                            const magnitude = Math.abs(pcm[frame]);
                            if (frame < tap - tolerance) {
                                earlyPeak = Math.max(earlyPeak, magnitude);
                            } else {
                                echoPeak = Math.max(echoPeak, magnitude);
                            }
                        }
                        const first = pcm.findIndex((sample) => Math.abs(sample) > 0.00005);
                        return {
                            finite: pcm.every(Number.isFinite),
                            earlyPeak,
                            echoPeak,
                            firstEchoFrame: first === -1 ? null : first - leadFrames,
                        };
                    }),
                };
            } finally {
                window.clearTimeout(deadline);
                controls.noteOff(pad);
                controls.setPadParam(pad, 'send_reverb', savedPad.sendReverb);
                controls.setPadDryRouted(pad, false);
                outputNode.disconnect(monitor);
                monitor.disconnect();
                monitor.port.close();
            }
        },
        { ...target, entryPath: ENTRY, source: toasterDelayMonitorSource }
    );
}

test.describe('Toaster kit shelf and sequencer', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Toaster' });
        await page.getByRole('button', { name: 'Kits', exact: true }).click();
    });

    test('loading Sourdough 808 selects that kit and remaps Closed HH to CH', async ({ page }) => {
        const created = await requireToasterProject(page);
        expect(created.raw.deviceState?.data.kit).toMatchObject({
            modalVoicing: 'named',
            voiceCalibration: 'balanced',
            percussionShaping: true,
            patterns: [{ id: 'A1' }],
            pads: Array.from({ length: 16 }, () => ({ engineParams: { resonator_tuning: 1 } })),
        });
        expect(
            created.otherRows
                .filter((track) => track.parentId === created.trackId)
                .map((track) => track.name)
                .slice(-2)
        ).toEqual(['FM Block', 'FM Bell']);
        const closedHh = page.getByRole('button', { name: 'Trigger Closed HH', exact: true });
        const ch = page.getByRole('button', { name: 'Trigger CH', exact: true });
        const load808 = page.getByRole('button', { name: 'Load kit Sourdough 808', exact: true });

        await expect(closedHh).toBeVisible();
        await expect(page.getByRole('button', { name: 'Trigger FM Block', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Trigger FM Bell', exact: true })).toBeVisible();
        await expect(ch).toHaveCount(0);
        await expect(load808).toHaveAttribute('aria-pressed', 'false');

        await load808.click();

        await expect(load808).toHaveAttribute('aria-pressed', 'true');
        await expect(ch).toBeVisible();
        await expect(closedHh).toHaveCount(0);
    });

    test('voices the cinematic kits and reopens the saved factory state', async ({ page }) => {
        const toaster = await requireToasterProject(page);
        for (const [kit, pads] of [
            ['Trap Dough', ['Snap']],
            ['Festival Loaf', ['Impact']],
            ['Cinematic Crumb', ['Taiko', 'Impact', 'Snap']],
        ] as const) {
            await page.getByRole('button', { name: `Load kit ${kit}`, exact: true }).click();
            for (const pad of pads) {
                await page.getByRole('button', { name: `Trigger ${pad}`, exact: true }).click();
            }
        }
        const saved = await requireToasterProject(page, { trackId: toaster.trackId });
        expect(saved.raw.deviceState?.data.kit).toMatchObject({
            pads: expect.arrayContaining([
                expect.objectContaining({ id: 1, name: 'Taiko', engineType: 'tom' }),
                expect.objectContaining({ id: 3, name: 'Impact', engineType: 'fm-perc' }),
                expect.objectContaining({ id: 4, name: 'Snap', engineType: 'fm-perc' }),
            ]),
        });
        await chooseProjectDirectory(page);
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Save/ }).click();
        await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
        await expect
            .poll(async () => (await readToasterProject(page, { trackId: toaster.trackId }))?.raw.deviceState, {
                timeout: 15_000,
            })
            .toEqual(saved.raw.deviceState);
        const savedKit = saved.raw.deviceState?.data.kit;
        expect(savedKit).toBeDefined();
        await expect
            .poll(
                () =>
                    page.evaluate(
                        async ({ entryPath, deviceId }) => {
                            const { toaster }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                            return toaster.toasterStore.value?.[deviceId]?.kit ?? null;
                        },
                        { entryPath: ENTRY, deviceId: toaster.deviceId }
                    ),
                { timeout: 15_000 }
            )
            .toEqual(savedKit);
    });

    const delayKits = [
        { name: 'Minimal Rye', pad: 5, sendDelay: 0.2, delayTime: 187.5, delayMix: 0.36, delayFeedback: 0 },
        { name: 'House Bread', pad: 5, sendDelay: 0.15, delayTime: 250, delayMix: 0.47, delayFeedback: 0 },
        { name: 'Garage Crouton', pad: 5, sendDelay: 0.15, delayTime: 125, delayMix: 0.38, delayFeedback: 0 },
        { name: 'Cinematic Crumb', pad: 2, sendDelay: 0.2, delayTime: 625, delayMix: 0.36, delayFeedback: 0.25 },
    ];

    for (const { name, pad, sendDelay, ...delay } of delayKits) {
        test(`reopens the saved factory delay for ${name}`, async ({ page }) => {
            const loadKit = page.getByRole('button', { name: `Load kit ${name}`, exact: true });
            await loadKit.click();
            await expect(loadKit).toHaveAttribute('aria-pressed', 'true');
            const saved = await requireToasterProject(page);
            const savedKit = saved.raw.deviceState?.data.kit;
            if (!savedKit || typeof savedKit !== 'object' || Array.isArray(savedKit) || !Array.isArray(savedKit.pads)) {
                throw new Error('The factory pick must author a complete kit in the project');
            }
            expect(savedKit).toMatchObject({ name, ...delay });
            expect(savedKit.pads[pad]).toMatchObject({ sendDelay });
            expect(saved.projected).toEqual(saved.raw);

            await chooseProjectDirectory(page);
            await page.getByRole('button', { name: 'Project menu', exact: true }).click();
            await page.getByRole('menuitem', { name: /^Save/ }).click();
            await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
            const onDisk = await page.evaluate(
                async ({ entryPath, projectId, trackId, deviceId }) => {
                    const { arrangement, crdt }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                    type Tracks = NonNullable<typeof arrangement.trackStore.value>;
                    const root = await navigator.storage.getDirectory();
                    const chosen = await root.getDirectoryHandle('chosen-project-directory');
                    const projects = await chosen.getDirectoryHandle('projects');
                    const directory = await projects.getDirectoryHandle(projectId);
                    const devices = [];
                    for await (const [name, handle] of directory as AsyncIterable<
                        [string, FileSystemDirectoryHandle | FileSystemFileHandle]
                    >) {
                        if (name.endsWith('.sdaw') && 'getFile' in handle) {
                            const file = await handle.getFile();
                            const decoded = await crdt.prepareExternalProjectDocument(
                                new Uint8Array(await file.arrayBuffer()),
                                projectId
                            );
                            const tracks = decoded.rootMediaSlots.tracks as Tracks;
                            devices.push(
                                tracks.tracks
                                    .find((track) => track.id === trackId)
                                    ?.devices.find((device) => device.id === deviceId)
                            );
                        }
                    }
                    return devices;
                },
                { entryPath: ENTRY, projectId: saved.projectId, trackId: saved.trackId, deviceId: saved.deviceId }
            );
            expect(onDisk).toContainEqual(saved.raw);

            await page.reload({ waitUntil: 'domcontentloaded' });
            await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
            await expect
                .poll(async () => {
                    const reopened = await readToasterProject(page, { trackId: saved.trackId });
                    if (!reopened) {
                        return null;
                    }
                    return { projectId: reopened.projectId, raw: reopened.raw, projected: reopened.projected };
                })
                .toEqual({ projectId: saved.projectId, raw: saved.raw, projected: saved.raw });
            await expect
                .poll(
                    () =>
                        page.evaluate(
                            async ({ entryPath, trackId, deviceId, pad }) => {
                                const { audio, toaster }: typeof import('./persistedHydrationEntry') = await import(
                                    entryPath
                                );
                                const device = audio
                                    .getTrackStrip(trackId)
                                    ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
                                const kit = toaster.toasterStore.value?.[deviceId]?.kit;
                                if (!device?.toasterControls?.ready || !kit) {
                                    return null;
                                }
                                const { name, delayTime, delayMix, delayFeedback } = kit;
                                return {
                                    name,
                                    delayTime,
                                    delayMix,
                                    delayFeedback,
                                    sendDelay: kit.pads[pad]?.sendDelay,
                                };
                            },
                            { entryPath: ENTRY, trackId: saved.trackId, deviceId: saved.deviceId, pad }
                        ),
                    { timeout: 15_000 }
                )
                .toEqual({ name, ...delay, sendDelay });

            const pcm = await captureReopenedToasterDelay(page, {
                trackId: saved.trackId,
                deviceId: saved.deviceId,
                pad,
                delayTime: delay.delayTime,
            });
            await test.info().attach('reopened Toaster delay PCM', {
                body: JSON.stringify(pcm, null, 2),
                contentType: 'application/json',
            });
            expect(pcm.channels).toHaveLength(2);
            for (const channel of pcm.channels) {
                expect(channel.finite).toBe(true);
                expect(channel.earlyPeak, 'silence before the reopened delay tap').toBeLessThan(0.000001);
                expect(channel.echoPeak, 'audible PCM at the reopened delay tap').toBeGreaterThan(0.00005);
                expect(channel.firstEchoFrame).not.toBeNull();
                expect(Math.abs((channel.firstEchoFrame ?? -1) - pcm.delayFrames)).toBeLessThanOrEqual(pcm.tolerance);
            }
        });
    }

    test('keeps performance columns aligned as kit results and sections change', async ({ page }) => {
        const toaster = page.getByRole('dialog', { name: 'Toaster', exact: true });
        const pads = toaster.getByRole('region', { name: 'Pads', exact: true });
        const sequence = toaster.getByRole('region', { name: 'Sequence', exact: true });
        const footer = toaster.locator('footer');
        const assertAlignment = async () => {
            await expect
                .poll(async () => {
                    const left = await pads.boundingBox();
                    const right = await sequence.boundingBox();
                    const below = await footer.boundingBox();
                    if (!left || !right || !below) {
                        return false;
                    }
                    const leftBottom = left.y + left.height;
                    const rightBottom = right.y + right.height;
                    return (
                        right.x >= left.x + left.width &&
                        Math.abs(left.y - right.y) <= 1 &&
                        Math.abs(leftBottom - rightBottom) <= 1 &&
                        below.y >= Math.max(leftBottom, rightBottom)
                    );
                })
                .toBe(true);
            await expect(footer).toBeVisible();
        };

        await assertAlignment();
        const search = page.getByRole('textbox', { name: 'Search Toaster kits' });
        await search.fill('no matching kit');
        await expect(page.getByRole('button', { name: 'Load kit Sourdough 808' })).toHaveCount(0);
        await assertAlignment();
        await search.clear();
        const kit = page.getByRole('button', { name: 'Load kit Sourdough 808' });
        await kit.click();
        await expect(kit).toHaveAttribute('aria-pressed', 'true');
        await assertAlignment();
        await toaster.getByRole('tab', { name: 'Pattern', exact: true }).click();
        await expect(page.getByTestId('toaster-step-0-0')).toBeVisible();
        await assertAlignment();
    });

    test('Kick step 1 toggles on and Close dismisses Toaster', async ({ page }) => {
        const toaster = page.getByRole('dialog', { name: 'Toaster', exact: true });
        await toaster.getByRole('tab', { name: 'Pattern', exact: true }).click();

        const off = page.getByRole('checkbox', { name: 'Kick step 1, off', exact: true });
        await expect(off).toHaveAttribute('aria-checked', 'false');

        await off.click();
        await expect(page.getByRole('checkbox', { name: /Kick step 1, on/ })).toHaveAttribute('aria-checked', 'true');

        const close = page.getByRole('button', { name: 'Close Toaster', exact: true });
        await close.click();
        await expect(close).toHaveCount(0);
    });

    test('Master drag and keyboard edits replay and persist on the mounted Toaster', async ({ page }) => {
        const first = await requireToasterProject(page);
        await page.getByRole('button', { name: 'Close Toaster', exact: true }).click();
        await open_browser_instrument({ page, instrument: 'Toaster' });
        const second = await requireToasterProject(page, { excludeTrackId: first.trackId });
        await restoreLegacyAbsentToasterState(page, second.trackId, second.deviceId);
        const selection = { trackId: second.trackId };
        const readTarget = () => readToasterProject(page, selection);
        const toaster = page.getByRole('dialog', { name: 'Toaster', exact: true });
        await toaster.getByRole('tab', { name: 'Pattern', exact: true }).click();
        const snare = page.getByRole('button', { name: 'Trigger Snare', exact: true });
        await snare.click();
        await expect(snare).toHaveAttribute('aria-pressed', 'true');
        await expect
            .poll(async () =>
                page.evaluate(
                    async ({ entryPath, trackId, deviceId }) => {
                        const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                        return (
                            audio.getTrackStrip(trackId)?.deviceNodes.find((device) => device.deviceId === deviceId)
                                ?.toasterControls?.ready === true
                        );
                    },
                    { entryPath: ENTRY, trackId: second.trackId, deviceId: second.deviceId }
                )
            )
            .toBe(true);
        await page.evaluate(
            async ({ entryPath, trackId, deviceId }) => {
                const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                const device = audio
                    .getTrackStrip(trackId)
                    ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
                const context = device?.outputNode.context;
                if (!(context instanceof AudioContext)) {
                    throw new TypeError('Toaster is not using a live AudioContext');
                }
                await context.resume();
            },
            { entryPath: ENTRY, trackId: second.trackId, deviceId: second.deviceId }
        );
        const transport = page.getByRole('region', { name: 'Sequence', exact: true });
        await transport.getByRole('button', { name: 'Play', exact: true }).click();
        const stop = transport.getByRole('button', { name: 'Stop', exact: true });
        await expect(stop).toBeVisible();
        const cursor = page.getByTestId('toaster-step-readout');
        const readStep = async () => Number((await cursor.innerText()).match(/Step\s+(\d+)/i)?.[1]);
        await expect.poll(readStep).toBeGreaterThan(1);
        const before = await requireToasterProject(page, selection);
        const runtimeBefore = await readToasterRuntime(page, second.deviceId);
        expect(runtimeBefore.state.isPlaying).toBe(true);
        expect(runtimeBefore.state.selectedPadIndex).toBe(1);
        expect(before.rawHasChunk).toBe(false);
        expect(before.projectedHasChunk).toBe(false);
        const master = page.getByRole('slider', { name: 'Master', exact: true });
        await master.scrollIntoViewIfNeeded();
        await expect(master).toHaveAttribute('aria-valuenow', '1');
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeGreaterThan(0.0001);
        const box = await master.boundingBox();
        if (!box) {
            throw new Error('Master knob has no bounds');
        }
        let x = box.x + box.width / 2;
        let y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y + 75);
        await expect(master).toHaveAttribute('aria-valuenow', '0');
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeLessThan(0.00001);
        expect(await readTarget()).toEqual(before);
        await page.mouse.move(x, y);
        await expect(master).toHaveAttribute('aria-valuenow', '1');
        await page.mouse.up();
        await expect.poll(readTarget).toEqual(before);
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeGreaterThan(0.0001);
        const stepBeforePreview = await readStep();
        await snare.click();
        expect(await readTarget()).toEqual(before);
        await expect.poll(readStep).not.toBe(stepBeforePreview);
        await expect(stop).toHaveAttribute('aria-pressed', 'true');
        await master.scrollIntoViewIfNeeded();
        const newBox = await master.boundingBox();
        if (!newBox) {
            throw new Error('Master knob has no bounds after preview');
        }
        x = newBox.x + newBox.width / 2;
        y = newBox.y + newBox.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        const values: number[] = [];
        const samples = [];
        for (const delta of [15, 30, 45]) {
            await page.mouse.move(x, y - delta);
            await expect
                .poll(async () => Number(await master.getAttribute('aria-valuenow')))
                .toBeGreaterThan(values.at(-1) ?? 1);
            await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
            values.push(Number(await master.getAttribute('aria-valuenow')));
            samples.push(await requireToasterProject(page, selection));
        }
        await page.mouse.up();
        await expect.poll(async () => (await readTarget())?.history.count).toBe(before.history.count + 1);
        const committed = await requireToasterProject(page, selection);
        expect(samples).toEqual([before, before, before]);
        expect(committed.history.latestType).toBe('setToasterMasterGain');
        expect(committed.otherRows).toEqual(before.otherRows);
        expect(committed.automation).toEqual(before.automation);
        const runtimeCommitted = await readToasterRuntime(page, second.deviceId);
        const { masterGain: originalGain, ...originalKit } = runtimeBefore.state.kit;
        const { masterGain: committedGain, ...committedKit } = runtimeCommitted.state.kit;
        expect(originalGain).toBe(1);
        expect(originalKit).not.toHaveProperty('modalVoicing');
        expect(committedGain).toBe(values.at(-1));
        expect(committedKit).toEqual(originalKit);
        expect(runtimeCommitted.state.selectedPadIndex).toBe(runtimeBefore.state.selectedPadIndex);
        expect(runtimeCommitted.state.isPlaying).toBe(true);
        expect(runtimeCommitted.selectedTrackId).toBe(runtimeBefore.selectedTrackId);
        await expect(snare).toHaveAttribute('aria-pressed', 'true');
        await expect(stop).toHaveAttribute('aria-pressed', 'true');
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        const redo = page.getByRole('button', { name: 'Redo', exact: true });
        await undo.click();
        await expect.poll(readTarget).toEqual(before);
        await expect(master).toHaveAttribute('aria-valuenow', '1');
        await redo.click();
        await expect.poll(readTarget).toEqual(committed);
        await expect(master).toHaveAttribute('aria-valuenow', String(values.at(-1)));
        await master.press('ArrowUp');
        await expect.poll(async () => (await readTarget())?.history.count).toBe(before.history.count + 2);
        const keyboard = await requireToasterProject(page, selection);
        expect(keyboard.history.latestType).toBe('setToasterMasterGain');
        await undo.click();
        await expect.poll(readTarget).toEqual(committed);
        await redo.click();
        await expect.poll(readTarget).toEqual(keyboard);
        await expect(snare).toHaveAttribute('aria-pressed', 'true');
        await expect(stop).toHaveAttribute('aria-pressed', 'true');
        await stop.click();
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeGreaterThan(0.0001);
        await master.press('Home');
        await expect(master).toHaveAttribute('aria-valuenow', '0');
        await expect.poll(async () => (await readTarget())?.history.count).toBe(before.history.count + 3);
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeLessThan(0.00001);
        await undo.click();
        await expect.poll(readTarget).toEqual(keyboard);
        expect(await sampleToasterAudio(page, second.trackId, second.deviceId)).toBeGreaterThan(0.0001);
        expect(await readTarget()).toEqual(keyboard);
        const firstAfter = await requireToasterProject(page, { trackId: first.trackId });
        expect(firstAfter.raw).toEqual(first.raw);
        expect(firstAfter.projected).toEqual(first.projected);

        await chooseProjectDirectory(page);
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Save/ }).click();
        await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
        const binaries = await page.evaluate(
            async ({ entryPath, projectId, trackId, deviceId }) => {
                const { arrangement, crdt }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                type Tracks = NonNullable<typeof arrangement.trackStore.value>;
                const root = await navigator.storage.getDirectory();
                const chosen = await root.getDirectoryHandle('chosen-project-directory');
                const projects = await chosen.getDirectoryHandle('projects');
                const directory = await projects.getDirectoryHandle(projectId);
                const files = [];
                for await (const [name, handle] of directory as AsyncIterable<
                    [string, FileSystemDirectoryHandle | FileSystemFileHandle]
                >) {
                    if (name.endsWith('.sdaw') && 'getFile' in handle) {
                        const file = await handle.getFile();
                        const decoded = await crdt.prepareExternalProjectDocument(
                            new Uint8Array(await file.arrayBuffer()),
                            projectId
                        );
                        const tracks = decoded.rootMediaSlots.tracks as Tracks;
                        files.push({
                            header: await file.slice(0, 4).text(),
                            device:
                                tracks.tracks
                                    .find((track) => track.id === trackId)
                                    ?.devices.find((device) => device.id === deviceId) ?? null,
                        });
                    }
                }
                return files;
            },
            { entryPath: ENTRY, projectId: keyboard.projectId, trackId: keyboard.trackId, deviceId: keyboard.deviceId }
        );
        expect(binaries).toContainEqual({ header: 'SDAW', device: keyboard.raw });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
        const { history, ...saved } = keyboard;
        await expect
            .poll(
                async () => {
                    const snapshot = await readTarget();
                    if (!snapshot) {
                        return null;
                    }
                    const { history, ...reopened } = snapshot;
                    return { reopened, latestType: history.latestType };
                },
                { timeout: 15_000 }
            )
            .toEqual({ reopened: saved, latestType: history.latestType });
        await expect(undo).toBeEnabled();
        await undo.click();
        const { history: _committedHistory, ...committedProject } = committed;
        await expect
            .poll(async () => {
                const snapshot = await readTarget();
                if (!snapshot) {
                    return null;
                }
                const { history, ...project } = snapshot;
                return { project, latestType: history.latestType };
            })
            .toEqual({ project: committedProject, latestType: 'setToasterMasterGain' });
    });

    for (const { name, kitVoicing } of [
        {
            name: 'Sourdough Acoustic',
            kitVoicing: {
                pads: [
                    { engineParams: { base_freq: 61 } },
                    { engineParams: { snappy: 0.78 } },
                    { engineType: 'hihat-fm-closed', chokeGroup: 1 },
                    { engineType: 'hihat-fm-open', chokeGroup: 1 },
                ],
            },
        },
        {
            name: 'Jazz Crouton',
            kitVoicing: {
                pads: [
                    { engineParams: { base_freq: 72 } },
                    { name: 'Brush' },
                    { engineType: 'hihat-fm-closed', chokeGroup: 1 },
                    { engineType: 'hihat-fm-open', chokeGroup: 1 },
                ],
            },
        },
        { name: 'Crusty Lo-Fi', kitVoicing: { lofiBits: 14, lofiRate: 30000, lofiMix: 0.38 } },
    ]) {
        test(`saves and cold-reopens the factory voicing for ${name}`, async ({ page }) => {
            const { trackId, deviceId, projectId } = await requireToasterProject(page);
            const kitButton = page.getByRole('button', { name: `Load kit ${name}`, exact: true });
            await kitButton.click();
            await expect(kitButton).toHaveAttribute('aria-pressed', 'true');

            const selection = { trackId };
            const { raw, projected } = await requireToasterProject(page, selection);
            const savedKit = raw.deviceState?.data.kit;
            const expectedPads = kitVoicing.pads;
            if (expectedPads !== undefined) {
                expect(savedKit).toMatchObject({
                    name,
                    pads: Array.from({ length: 16 }, (_, index) => expectedPads[index] ?? {}),
                });
            } else {
                expect(savedKit).toMatchObject({ name, ...kitVoicing });
            }
            expect(projected.deviceState).toEqual(raw.deviceState);

            await chooseProjectDirectory(page);
            await page.getByRole('button', { name: 'Project menu', exact: true }).click();
            await page.getByRole('menuitem', { name: /^Save/ }).click();
            await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
            expect(await readSavedToasterDevices(page, { projectId, trackId, deviceId })).toContainEqual({
                header: 'SDAW',
                device: raw,
            });

            await page.reload({ waitUntil: 'domcontentloaded' });
            await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
            await expect
                .poll(async () => {
                    const snapshot = await readToasterProject(page, selection);
                    return (
                        snapshot && {
                            projectId: snapshot.projectId,
                            deviceId: snapshot.deviceId,
                            raw: snapshot.raw.deviceState,
                            projected: snapshot.projected.deviceState,
                        }
                    );
                })
                .toEqual({ projectId, deviceId, raw: raw.deviceState, projected: raw.deviceState });
        });
    }

    test('the second Toaster replays its Latin Loaf pick and cold-reopens its hand percussion', async ({
        page,
    }, testInfo) => {
        const first = await requireToasterProject(page);
        const close = page.getByRole('button', { name: 'Close Toaster', exact: true });
        await close.click();
        await expect(close).toHaveCount(0);
        await open_browser_instrument({ page, instrument: 'Toaster' });
        const toaster = await requireToasterProject(page, { excludeTrackId: first.trackId });
        await restoreLegacyAbsentToasterState(page, toaster.trackId, toaster.deviceId);
        const selection = { trackId: toaster.trackId };
        const readTarget = () => readToasterProject(page, selection);
        await page.evaluate(
            async ({ entryPath, trackId }) => {
                const { command }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                await command.executeAppAction({
                    type: 'renameTrack',
                    payload: { trackId, name: 'Kit history sentinel' },
                });
            },
            { entryPath: ENTRY, trackId: toaster.trackId }
        );

        const before = await requireToasterProject(page, selection);
        const { history: beforeHistory, ...beforeProject } = before;
        await page.getByRole('button', { name: 'Kits', exact: true }).click();
        const latin = page.getByRole('button', { name: 'Load kit Latin Loaf', exact: true });
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        const redo = page.getByRole('button', { name: 'Redo', exact: true });
        expect(before.trackName).toBe('Kit history sentinel');
        expect(before.rawHasChunk).toBe(false);
        expect(before.projectedHasChunk).toBe(false);
        await expect(latin).toHaveAttribute('aria-pressed', 'false');
        expect(beforeHistory.latestType).toBe('renameTrack');

        const rye = page.getByRole('button', { name: 'Load kit Rye 909', exact: true });
        await rye.click();
        await expect(rye).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => (await readTarget())?.history.count).toBe(beforeHistory.count + 1);
        const ryeSelected = await requireToasterProject(page, selection);
        expect(ryeSelected.raw.deviceState?.data.kit).toMatchObject({
            voiceCalibration: 'balanced',
            percussionShaping: true,
            circuitCrunch: true,
            modalVoicing: 'named',
            patterns: [{ id: 'A1' }],
            pads: expect.arrayContaining([
                expect.objectContaining({ id: 5, engineParams: { resonator_tuning: 1, cymbal_articulation: 1 } }),
                expect.objectContaining({ id: 9, engineParams: { resonator_tuning: 1, cymbal_articulation: 2 } }),
                expect.objectContaining({ id: 10, engineParams: { resonator_tuning: 1, cymbal_articulation: 1 } }),
            ]),
        });
        await undo.click();
        await expect.poll(() => readTarget()).toEqual(before);

        await latin.click();
        await expect(latin).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => (await readTarget())?.history.count).toBe(beforeHistory.count + 1);
        const selected = await requireToasterProject(page, selection);
        expect(selected.rawHasChunk).toBe(true);
        expect(selected.raw.deviceState?.data.kit).toMatchObject({
            voiceCalibration: 'balanced',
            percussionShaping: true,
            circuitCrunch: true,
            modalVoicing: 'named',
            patterns: [{ id: 'A1' }],
        });
        expect(selected.projectedHasChunk).toBe(true);
        expect(selected.raw).toEqual(selected.projected);
        const handPercussion = [
            { pad: 7, name: 'Guiro', articulation: 1 },
            { pad: 11, name: 'Cabasa', articulation: 3 },
            { pad: 13, name: 'Shaker', articulation: 4 },
        ];
        const loaded = await readToasterRuntime(page, toaster.deviceId);
        for (const { pad, name, articulation } of handPercussion) {
            expect(loaded.state.kit.pads[pad]).toMatchObject({
                name,
                midiNote: 36 + pad,
                engineType: 'shaker',
                engineParams: { hand_percussion_articulation: articulation },
            });
        }
        expect(selected.otherRows).toEqual(before.otherRows);
        expect(selected.automation).toEqual(before.automation);
        expect(selected.history.latestType).toBe('setToasterFactoryKit');
        expect(selected.history.latestGroupId).toBeTruthy();

        await page.getByRole('button', { name: 'Trigger Guiro', exact: true }).click();
        expect(await readTarget()).toEqual(selected);

        await undo.click();
        await expect.poll(() => readTarget()).toEqual(before);
        await expect(latin).toHaveAttribute('aria-pressed', 'false');

        await redo.click();
        await expect(latin).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(() => readTarget()).toEqual(selected);

        const measureHandPercussion = async () => {
            await expect
                .poll(
                    () =>
                        page.evaluate(
                            async ({ entryPath, trackId, deviceId }) => {
                                const { audio }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                                return (
                                    audio
                                        .getTrackStrip(trackId)
                                        ?.deviceNodes.find((candidate) => candidate.deviceId === deviceId)
                                        ?.toasterControls?.ready === true
                                );
                            },
                            { entryPath: ENTRY, trackId: toaster.trackId, deviceId: toaster.deviceId }
                        ),
                    { timeout: 15_000 }
                )
                .toBe(true);
            const observations = [];
            for (const { pad, name } of handPercussion) {
                const audio = await measureToasterFolderAudio(page, toaster.trackId, toaster.deviceId, pad, 100);
                expect(audio.peak, `${name} after an isolated trigger`).toBeGreaterThan(
                    Math.max(0.005, 4 * audio.precedingPeak)
                );
                observations.push(audio);
            }
            const [guiro, cabasa, shaker] = observations;
            expect(cabasa.centroidHz).toBeGreaterThan(guiro.centroidHz * 1.25);
            expect(shaker.centroidHz).toBeGreaterThan(guiro.centroidHz * 1.25);
            return observations;
        };
        const audioBefore = await measureHandPercussion();

        await chooseProjectDirectory(page);
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Save/ }).click();
        await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
        const binaries = await readSavedToasterDevices(page, selected);
        expect(binaries).toContainEqual({ header: 'SDAW', device: selected.raw });

        await page.reload({ waitUntil: 'domcontentloaded' });
        const transport = page.getByRole('group', { name: 'Playback controls' });
        await expect(transport).toBeVisible({ timeout: 45_000 });
        const { history, ...saved } = selected;
        await expect
            .poll(
                async () => {
                    const snapshot = await readTarget();
                    if (!snapshot) {
                        return null;
                    }
                    const { history, ...reopened } = snapshot;
                    return { reopened, latestType: history.latestType, latestGroupId: history.latestGroupId };
                },
                { timeout: 15_000 }
            )
            .toEqual({ reopened: saved, latestType: history.latestType, latestGroupId: history.latestGroupId });

        await transport.getByRole('button', { name: 'Play', exact: true }).click();
        await transport.getByRole('button', { name: 'Stop', exact: true }).click();
        const audioAfter = await measureHandPercussion();
        await testInfo.attach('hand-percussion-live-pcm', {
            body: JSON.stringify({ handPercussion, audioBefore, audioAfter }),
            contentType: 'application/json',
        });
        for (const [index, { name }] of handPercussion.entries()) {
            expect(audioAfter[index].peak / audioBefore[index].peak, `${name} folder level after reopen`).toBeCloseTo(
                1,
                1
            );
        }

        await expect(undo).toBeEnabled();
        await undo.click();
        await expect
            .poll(async () => {
                const snapshot = await readTarget();
                if (!snapshot) {
                    return null;
                }
                const { history: _history, ...project } = snapshot;
                return project;
            })
            .toEqual(beforeProject);
    });
    test('the second Toaster replays and cold-reopens Rye 909 percussion', async ({ page }, testInfo) => {
        const first = await requireToasterProject(page);
        await page.getByRole('button', { name: 'Close Toaster', exact: true }).click();
        await open_browser_instrument({ page, instrument: 'Toaster' });
        const toaster = await requireToasterProject(page, { excludeTrackId: first.trackId });
        await restoreLegacyAbsentToasterState(page, toaster.trackId, toaster.deviceId);
        const selection = { trackId: toaster.trackId };
        const readTarget = () => readToasterProject(page, selection);
        const before = await requireToasterProject(page, selection);
        await page.getByRole('button', { name: 'Kits', exact: true }).click();
        const rye = page.getByRole('button', { name: 'Load kit Rye 909', exact: true });
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        const redo = page.getByRole('button', { name: 'Redo', exact: true });
        await rye.click();
        await expect(rye).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => (await readTarget())?.history.count).toBe(before.history.count + 1);
        const selected = await requireToasterProject(page, selection);
        expect(selected.raw).toEqual(selected.projected);
        expect(selected.otherRows).toEqual(before.otherRows);
        expect(selected.automation).toEqual(before.automation);
        expect(selected.history.latestType).toBe('setToasterFactoryKit');
        expect(selected.raw.deviceState?.data.kit).toMatchObject({
            voiceCalibration: 'balanced',
            percussionShaping: true,
            circuitCrunch: true,
            modalVoicing: 'named',
            patterns: [{ id: 'A1' }],
            pads: expect.arrayContaining([
                expect.objectContaining({ id: 5, engineParams: { resonator_tuning: 1, cymbal_articulation: 1 } }),
                expect.objectContaining({ id: 9, engineParams: { resonator_tuning: 1, cymbal_articulation: 2 } }),
                expect.objectContaining({ id: 10, engineParams: { resonator_tuning: 1, cymbal_articulation: 1 } }),
            ]),
        });
        expect(selected.raw.deviceState?.data.kit).toHaveProperty(
            'pads.14',
            expect.objectContaining({ name: 'FM Tick', midiNote: 50 })
        );
        expect(selected.raw.deviceState?.data.kit).toHaveProperty(
            'pads.15',
            expect.objectContaining({ name: 'CR-78 Ring', midiNote: 51 })
        );
        const fmTick = { index: 14, label: 'FM Tick', attackSlopeRange: [0.85, 1.5] } as const;
        const ring = { index: 15, label: 'CR-78 Ring', attackSlopeRange: [0.05, 0.09] } as const;
        const beforeSave = [await auditionPad(page, selected, fmTick), await auditionPad(page, selected, ring)];
        expect(await readTarget()).toEqual(selected);
        await undo.click();
        await expect.poll(() => readTarget()).toEqual(before);
        await redo.click();
        await expect.poll(() => readTarget()).toEqual(selected);
        await expect(rye).toHaveAttribute('aria-pressed', 'true');

        await chooseProjectDirectory(page);
        await page.getByRole('button', { name: 'Project menu', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Save/ }).click();
        await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
        expect(await readSavedToasterDevices(page, selected)).toContainEqual({ header: 'SDAW', device: selected.raw });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
        const { history: _history, ...saved } = selected;
        await expect
            .poll(
                async () => {
                    const snapshot = await readTarget();
                    if (!snapshot) {
                        return null;
                    }
                    const { history: _reopenedHistory, ...reopened } = snapshot;
                    return reopened;
                },
                { timeout: 15_000 }
            )
            .toEqual(saved);
        await page
            .getByRole('grid', { name: /Track list/i })
            .locator(`[role="row"][data-track-id="${selected.trackId}"]`)
            .locator('[data-track-menu-anchor] > span')
            .first()
            .click();
        const inspectorToggle = page.getByRole('button', { name: 'Toggle inspector' });
        if ((await inspectorToggle.getAttribute('aria-pressed')) !== 'true') {
            await inspectorToggle.click();
        }
        await page.getByTestId(`device-card-${selected.deviceId}`).click();
        const afterReopen = [await auditionPad(page, selected, fmTick), await auditionPad(page, selected, ring)];
        await testInfo.attach('toaster-percussion-audition', {
            body: JSON.stringify({ beforeSave, afterReopen }, null, 2),
            contentType: 'application/json',
        });
    });
    test('Jazz brush and cross stick retain distinct worklet output after saving and reopening', async ({ page }) => {
        const missing = await requireToasterProject(page);
        await restoreLegacyAbsentToasterState(page, missing.trackId, missing.deviceId);
        await page.getByRole('button', { name: 'Close Toaster', exact: true }).click();
        await open_browser_instrument({ page, instrument: 'Toaster' });
        const target = await requireToasterProject(page, { excludeTrackId: missing.trackId });
        const jazz = page.getByRole('button', { name: 'Load kit Jazz Crouton', exact: true });
        await page.getByRole('button', { name: 'Kits', exact: true }).click();
        await jazz.click();
        await expect(jazz).toHaveAttribute('aria-pressed', 'true');

        const openSavedKit = async () => {
            await expect
                .poll(() => readToasterProject(page, { trackId: target.trackId }), { timeout: 15_000 })
                .not.toBeNull();
            const row = page
                .getByRole('grid', { name: 'Track list' })
                .locator(`[role="row"][data-track-id="${target.trackId}"]`);
            await expect(row).toBeVisible();
            // A drum folder's row: a click near its left edge lands on the fold arrow, so press its name.
            await row.locator('[data-track-menu-anchor] > span').first().click();
            await expect(row).toHaveAttribute('aria-selected', 'true');
            await page.getByTestId(`device-card-${target.deviceId}`).click();
            await expect(page.getByRole('button', { name: 'Close Toaster', exact: true })).toBeVisible();
        };
        const saveAndReload = async () => {
            await page.getByRole('button', { name: 'Project menu', exact: true }).click();
            await page.getByRole('menuitem', { name: /^Save/ }).click();
            await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 45_000 });
            await openSavedKit();
        };
        const capture = (pad: number, label: string) =>
            captureToasterPadHit(page, target.trackId, target.deviceId, pad, label);
        const brush = await capture(1, 'Brush');
        const crossStick = await capture(4, 'Cross Stick');
        expect(brush.peak).toBeGreaterThan(0.003);
        expect(brush.earlyShare).toBeLessThan(0.2);
        expect(crossStick.peak).toBeGreaterThan(0.01);
        expect(crossStick.earlyShare).toBeGreaterThan(0.6);
        expect(crossStick.earlyShare).toBeLessThan(0.98);

        // Craft a pre-upgrade explicit kit through the same project-action boundary.
        await page.evaluate(
            async ({ entryPath, trackId, deviceId }) => {
                const { arrangement, command, toaster }: typeof import('./persistedHydrationEntry') = await import(
                    entryPath
                );
                const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
                const device = track?.devices.find((candidate) => candidate.id === deviceId);
                const state = toaster.toasterStore.value?.[deviceId];
                if (!track || !device?.deviceState || !state) {
                    throw new Error('The Jazz preset must be written before crafting a legacy snapshot');
                }
                const kit = structuredClone(state.kit);
                delete kit.percussionShaping;
                delete kit.voiceCalibration;
                for (const pad of kit.pads) {
                    delete pad.engineParams.hand_percussion_articulation;
                }
                kit.pads[1].engineType = 'shaker';
                kit.pads[4].engineType = 'rimshot';
                await command.executeAppAction({
                    type: 'setToasterFactoryKit',
                    payload: {
                        trackId,
                        deviceId,
                        deviceIds: track.devices.map((candidate) => candidate.id),
                        label: 'Load explicit legacy Jazz fixture',
                        before: device.deviceState,
                        after: { version: device.deviceState.version, data: { ...device.deviceState.data, kit } },
                    },
                });
            },
            { entryPath: ENTRY, trackId: target.trackId, deviceId: target.deviceId }
        );
        await expect
            .poll(async () => (await readToasterRuntime(page, target.deviceId)).state.kit.pads[4]?.engineType)
            .toBe('rimshot');
        const legacyBefore = await requireToasterProject(page, { trackId: target.trackId });
        const legacyCrossStick = await capture(4, 'Cross Stick');
        const legacyBrush = await capture(1, 'Brush');
        expect(legacyCrossStick.peak).toBeGreaterThan(0.01);
        expect(legacyCrossStick.earlyShare).toBeGreaterThan(0.98);
        expect(legacyBrush.peak).toBeGreaterThan(0.003);
        // The saved shaker carries substantially more of its energy beyond 100 ms.
        expect(legacyBrush.lateShare).toBeGreaterThan(brush.lateShare + 0.25);

        await chooseProjectDirectory(page);
        await saveAndReload();
        const legacyAfter = await requireToasterProject(page, { trackId: target.trackId });
        expect(legacyAfter.raw).toEqual(legacyBefore.raw);
        expect((await requireToasterProject(page, { trackId: missing.trackId })).rawHasChunk).toBe(false);
        const reopenedLegacyBrush = await capture(1, 'Brush');
        expect(reopenedLegacyBrush.lateShare).toBeGreaterThan(brush.lateShare + 0.25);
        for (const [reopened, original] of [
            [reopenedLegacyBrush, legacyBrush],
            [await capture(4, 'Cross Stick'), legacyCrossStick],
        ]) {
            expect(Math.abs(reopened.peak / original.peak - 1)).toBeLessThan(0.2);
            expect(Math.abs(reopened.earlyShare - original.earlyShare)).toBeLessThan(0.035);
            expect(Math.abs(reopened.lateShare - original.lateShare)).toBeLessThan(0.12);
        }

        await page.getByRole('button', { name: 'Kits', exact: true }).click();
        await jazz.click();
        await expect
            .poll(async () => (await readToasterRuntime(page, target.deviceId)).state.kit.pads[4]?.engineType)
            .toBe('cross-stick');
        const factoryBefore = await requireToasterProject(page, { trackId: target.trackId });
        await saveAndReload();
        const factoryAfter = await requireToasterProject(page, { trackId: target.trackId });
        expect(factoryAfter.raw).toEqual(factoryBefore.raw);
        expect(await capture(1, 'Brush')).toEqual({
            peak: expect.closeTo(brush.peak, 2),
            earlyShare: expect.closeTo(brush.earlyShare, 2),
            lateShare: expect.closeTo(brush.lateShare, 2),
        });
        expect(await capture(4, 'Cross Stick')).toEqual({
            peak: expect.closeTo(crossStick.peak, 2),
            earlyShare: expect.closeTo(crossStick.earlyShare, 2),
            lateShare: expect.closeTo(crossStick.lateShare, 2),
        });
    });
});
