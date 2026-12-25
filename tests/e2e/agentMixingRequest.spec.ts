import { type Page } from '@playwright/test';

import { advertisedAnswerCandidateId } from '../../src/modules/AiRuntime/useCases/__tests__/answerWireFixture';

import { admitLoopbackProvider } from './admitLoopbackProvider';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { startScriptedToolProvider, type ScriptedToolRequest } from './scriptedToolProvider';

const PROMPT = 'Match Drums loudness to Bass over Chorus';

type FixtureSubjects = { drumsId: string; bassId: string; deviceId: string; trimId: string; sectionId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new TypeError('Expected a published planning object.');
    }
    return value;
}
function array(value: unknown): unknown[] {
    if (!Array.isArray(value)) {
        throw new TypeError('Expected a published planning array.');
    }
    return value;
}
function text(value: unknown): string {
    if (typeof value !== 'string') {
        throw new TypeError('Expected an actual published candidate ID.');
    }
    return value;
}

/** Select only IDs and semantics in the genuine hosted schema and complete shared view. */
function comparisonIntake(request: ScriptedToolRequest, drumsId: string, bassId: string) {
    const tool = request.tools.find((candidate) => candidate.function.name === 'selectCreativeInterpretation');
    if (tool === undefined) {
        throw new Error('Missing the actual joint intake tool.');
    }
    const properties = tool.function.parameters.properties;
    const view = record(JSON.parse((tool.function.description ?? '').split('View: ').at(-1) ?? 'null'));
    const targets = array(view.targets).map(array);
    const targetIds = array(record(record(properties.targetCandidateIds).items).enum).map(text);
    const dimensionIds = array(record(record(properties.editDimensionCandidateIds).items).enum).map(text);
    const dimensions = array(view.dimensions).map(text);
    const targetIndex = targets.findIndex((row) => row[1] === 'track' && row[4] === 'Drums');
    const dimensionIndex = dimensions.indexOf('processing');
    const metric = array(record(properties.metricIntent).anyOf)
        .map(record)
        .find((branch) => branch.properties !== undefined);
    if (targetIndex < 0 || dimensionIndex < 0 || metric === undefined) {
        throw new Error('The actual catalog did not admit the requested bounded comparison.');
    }
    const objectiveProperties = record(record(record(record(metric.properties).objectives).items).properties);
    const objectiveIds = array(record(objectiveProperties.objectiveId).enum).map(text);
    const expectations = array(view.metricExpectations).map(array);
    const policies = array(view.metricPolicies).map(text);
    const policyIndex = policies.indexOf('integrated-loudness-match-v1');
    const objectiveIndex = array(view.metricObjectives)
        .map(array)
        .findIndex((row) =>
            array(row[6]).some((reference) => {
                if (typeof reference !== 'number' || !Number.isSafeInteger(reference)) {
                    throw new TypeError('Expected a published metric expectation index.');
                }
                const expectation = reference < 0 ? undefined : expectations.at(reference);
                if (expectation === undefined) {
                    return false;
                }
                return (
                    policyIndex >= 0 &&
                    expectation[5] === policyIndex &&
                    expectation[2] === 'match-current' &&
                    expectation[4] === 0.1
                );
            })
        );
    const objectiveId = objectiveIndex < 0 ? undefined : objectiveIds.at(objectiveIndex);
    if (objectiveIndex < 0 || objectiveId === undefined) {
        throw new Error('Missing the actual published loudness-match policy objective.');
    }
    return {
        id: 'metric-intake',
        name: tool.function.name,
        arguments: {
            catalogId: text(record(properties.catalogId).const),
            modeId: 'edit',
            uncertainty: 'none',
            targetCandidateIds: [text(targetIds[targetIndex])],
            editDimensionCandidateIds: [text(dimensionIds[dimensionIndex])],
            constraintCandidateIds: [],
            creationSlotIds: [],
            answer: null,
            metricIntent: {
                kind: 'comparative',
                uncertainty: 'none',
                objectives: [
                    {
                        objectiveId,
                        scopeCandidateId: advertisedAnswerCandidateId(request, drumsId),
                        referenceScopeCandidateId: advertisedAnswerCandidateId(request, bassId),
                        rangeCandidateId: advertisedAnswerCandidateId(request, 'Chorus', 'ranges'),
                    },
                ],
            },
        },
    };
}

async function projectTruth(page: Page) {
    return page.evaluate(async () => {
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const command: typeof import('../../src/modules/Command/stores') =
            await import('/src/modules/Command/stores/index.ts');
        const history: typeof import('../../src/modules/CrdtDocument/stores') =
            await import('/src/modules/CrdtDocument/stores/index.ts');
        const tracks: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        crdt.settlePendingProjectWritesAndCaptureRevision();
        const pcm = [];
        for (const track of tracks.trackStore.value?.tracks ?? []) {
            for (const clip of track.clips) {
                if (clip.audioBufferId === undefined) {
                    continue;
                }
                const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                if (buffer === null) {
                    throw new Error('A real source buffer disappeared.');
                }
                const hashes = [];
                for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                    const samples = buffer.getChannelData(channel);
                    const hash = await crypto.subtle.digest(
                        'SHA-256',
                        new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
                    );
                    hashes.push(
                        Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('')
                    );
                }
                pcm.push({ id: clip.audioBufferId, hashes });
            }
        }
        return {
            revision: crdt.captureProjectRevision(),
            document: JSON.stringify(crdt.getCrdtDoc('root')),
            undo: JSON.stringify(command.undoHistoryStore.value),
            history: JSON.stringify(history.actionHistoryStore.value),
            pcm,
        };
    });
}

async function fixtureState(page: Page, subjects: FixtureSubjects) {
    return page.evaluate(async ({ drumsId, bassId, deviceId, trimId, sectionId }) => {
        const stores: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
            await import('/src/modules/Arrangement/useCases/index.ts');
        const project: typeof import('../../src/modules/Project/stores') =
            await import('/src/modules/Project/stores/index.ts');
        const section = stores.markerStore.value?.sections.find((entry) => entry.id === sectionId);
        const projectId = project.projectStore.value?.projectId;
        if (section === undefined || projectId === undefined) {
            throw new Error('Missing genuine fixture identity.');
        }
        return {
            projectId,
            tracks: [drumsId, bassId].map((id) => {
                const track = stores.trackStore.value?.tracks.find((entry) => entry.id === id);
                if (track === undefined) {
                    throw new Error('Missing genuine fixture track.');
                }
                return {
                    id: track.id,
                    name: track.name,
                    gain: track.gain,
                    clips: track.clips.map((clip) => ({ id: clip.id, audioBufferId: clip.audioBufferId })),
                    devices: track.devices.map((device) => ({ id: device.id, type: device.type })),
                };
            }),
            section: { id: section.id, name: section.name, startBeat: section.startBeat, endBeat: section.endBeat },
            levels: [deviceId, trimId].map((id) => arrangement.getEligibleDeviceParameterValues(id)?.['gain-level']),
        };
    }, subjects);
}

type ProbeBlock = {
    frame: number;
    selected: number[];
    upstream: number[];
    clock: { ordinal: number; raw: number; native: number | null; length: number };
};

type SourceStart = {
    accepted: boolean;
    side: 'baseline' | 'preview';
    frame: number;
    callTime: number;
    requestedWhen: number | null;
    gain: number;
    expectedGain: number;
    offset: number;
    duration: number | null;
    frames: number;
    expectedFrames: number;
};

type Invocation = {
    start: SourceStart;
    buffer: AudioBuffer | null;
    before: number;
    after: number;
    capturedBlocks: number;
    immediate: boolean;
};

type OnsetCrossing = { native: number | null; index: number; length: number; threshold: number };

type AuditionFit = {
    residual: number;
    bestShift: number;
    audioFrame: number;
    startLagFrames: number;
    count: number;
    windowEndFrame: number;
    outputEnergy: number;
    upstreamEnergy: number;
};
type ReferenceEvidence = {
    invocation: [number, number];
    search?: [number, number];
    matches?: number[];
    firstSound?: number;
    prefix?: [number, number];
    fitted?: number[];
    onset: OnsetCrossing | null;
};
type AuditionReference =
    | { status: 'pending' }
    | { status: 'refused'; reason: string; evidence: ReferenceEvidence }
    | { status: 'dated'; result: AuditionFit; evidence: ReferenceEvidence };

function expectBoundaryFit(reference: AuditionReference | undefined, origin: number) {
    if (reference?.status !== 'dated') {
        throw new Error(`Boundary PCM date refused: ${JSON.stringify(reference)}`);
    }
    const { result, evidence } = reference;
    expect(result.audioFrame).toBe(origin);
    expect(result.bestShift).toBe(0);
    expect(result.residual).toBeLessThan(0.00001);
    expect(result.count).toBe(1024);
    expect(evidence.fitted).toHaveLength(8);
    const fit = evidence.fitted?.[0];
    const searchEnd = evidence.search?.[1];
    if (fit === undefined || searchEnd === undefined) {
        throw new Error(`Boundary fit dates unavailable: ${JSON.stringify(evidence)}`);
    }
    expect(fit).toBeGreaterThanOrEqual(searchEnd);
    return evidence;
}

type OnsetHistory = { rows: number[]; count: number; threshold: number };
declare global {
    var __auditionStartLagFrames: number | undefined;
    var measuredAuditionProbe:
        | {
              blocks: ProbeBlock[];
              starts: SourceStart[];
              armOnset: (side: 'baseline' | 'preview') => Promise<void>;
              reset: () => void;
              close: () => void;
              holdResume: () => Promise<void>;
              releaseResume: () => void;
              resumeFrame: () => number | null;
              gateCuts: () => { toPreviewOutput: boolean; time: number; calledAt: number; stack: string }[];
              resumeCalls: () => { time: number; frame: number; calledAt: number; stack: string }[];
              failureReceipt: () => Promise<unknown>;
              residual: () => AuditionReference;
              boundaryControls: (origin: number) => {
                  upper: AuditionReference;
                  earliest: AuditionReference;
                  outside: AuditionReference;
              };
          }
        | undefined;
}

/** What the product asked of its source start call. */
function expectProductStart(start: SourceStart | undefined, side: 'baseline' | 'preview') {
    expect(start, 'the product never started a source').toBeDefined();
    if (start === undefined) {
        return;
    }
    expect(
        start.requestedWhen === null || start.requestedWhen <= start.callTime,
        'the product asked for a delayed start'
    ).toBe(true);
    expect(start.side).toBe(side);
    expect(start.gain).toBe(Math.fround(start.expectedGain));
    expect(start.offset).toBe(0);
    expect(start.duration).toBeNull();
    expect(start.frames).toBe(start.expectedFrames);
    expect(start.frames).toBeGreaterThan(0);
    expect(start.gain).toBeGreaterThan(0);
    expect(start.gain).toBeLessThanOrEqual(1);
}

/**
 * Wait until the looping programme is in the first half of a pass that is already sounding, and
 * return the audio frame of that pass's seam. A scheduled pass is one buffer source per clip, which
 * no main-thread stall interrupts. Only the seam needs the main-thread scheduler again: when a
 * stall outlasts its look-ahead there, the next pass starts at the first late tick and the
 * programme is silent until then (the late policy in startPlayheadScheduler.ts). An action taken
 * here keeps a programme window read just after it inside audio that is already scheduled.
 */
async function awaitSoundingPassFirstHalf(page: Page): Promise<number> {
    return page.evaluate(async () => {
        const transport: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const sampleRate = audio.readAudioEngine().context.sampleRate;
        const deadline = performance.now() + 10_000;
        for (;;) {
            const state = transport.transportStore.value;
            if (!state?.isPlaying || !state.isLooping || state.loopEnd <= state.loopStart) {
                throw new Error('The programme must be looping while it is measured.');
            }
            // The scheduler's committed anchor: a beat and the audio instant it is for.
            const { beat, audioTimeSeconds } = transport.playheadClockRef;
            if (beat >= state.loopStart && beat < (state.loopStart + state.loopEnd) / 2) {
                const secondsToSeam = ((state.loopEnd - beat) * 60) / state.tempo;
                return Math.round((audioTimeSeconds + secondsToSeam) * sampleRate);
            }
            if (performance.now() > deadline) {
                throw new Error('The looping programme never reached the first half of a pass.');
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    });
}

const PHASE_PROCESSOR_SOURCE = `
const PHASE_SCALE = 2 ** 22;
const PHASE_PARAMETERS = [{ name: 'phase', defaultValue: 0, automationRate: 'a-rate' }];
function phaseOffset(phase, length) {
    if (phase.length !== length || length !== 128 || phase[length - 1] >= 0.5) {
        return null;
    }
    const first = Math.round(phase[0] * PHASE_SCALE);
    for (let i = 0; i < length; i++) {
        if (Math.round(phase[i] * PHASE_SCALE) !== first + i) {
            return null;
        }
    }
    return first;
}
function phaseDate(probe, phase, length, frame) {
    const start = probe.phaseStart;
    if (!Number.isSafeInteger(start) || probe.phaseBroken) {
        return null;
    }
    const offset = phaseOffset(phase, length);
    const date = offset === null ? null : start + offset;
    if (!probe.phaseAdmitted && offset === 128 && probe.previousNative === start &&
        probe.previousRaw === start && probe.previousFrame === start &&
        currentFrame === start + 128 && frame === currentFrame) {
        probe.phaseAdmitted = true;
    }
    if (probe.phaseAdmitted && (date === null || date % 128 !== 0 ||
        (probe.previousNative !== null && date !== probe.previousNative + 128))) {
        probe.phaseAdmitted = false;
        probe.phaseBroken = true;
    }
    probe.previousRaw = currentFrame;
    probe.previousFrame = frame;
    probe.previousNative = date;
    return probe.phaseAdmitted ? date : null;
}`;

const ONSET_PROCESSOR_SOURCE = `class AuditionOnset extends AudioWorkletProcessor {
    static get parameterDescriptors() { return PHASE_PARAMETERS; }
    ordinal = 0;
    previousNative = null;
    history = new Float64Array(512 * 7);
    historyCount = 0;
    afterCrossing = 0;
    clock = createWorkletFrameClock();
    ready = false;
    found = false;
    constructor(options) {
        super();
        this.threshold = options.processorOptions.threshold;
        this.phaseStart = options.processorOptions.phaseStart;
        this.capture = options.processorOptions.capture === true;
        this.port.onmessage = (event) => {
            if (event.data.flush) {
                this.port.postMessage({ flushed: true, rows: Array.from(this.history), count: this.historyCount, threshold: this.threshold });
            }
        };
    }
    process(inputs, [[output]], { phase }) {
        const frame = advanceWorkletFrameClock(this.clock, currentFrame, output.length);
        // The live source is connected after the clock has seen a silent quantum.
        if (!this.ready) {
            this.ready = true;
            this.port.postMessage({ ready: true });
        }
        const samples = inputs[0]?.[0] ?? [];
        const native = phaseDate(this, phase, output.length, frame);
        if (this.capture && (!this.found || this.afterCrossing++ < 2)) {
            let first = -1;
            let crossing = -1;
            for (let i = 0; i < samples.length; i++) {
                if (first < 0 && samples[i] !== 0) {
                    first = i;
                }
                if (crossing < 0 && Math.abs(samples[i]) >= this.threshold) {
                    crossing = i;
                }
            }
            const offset = (this.historyCount++ % 512) * 7;
            this.history[offset] = this.ordinal;
            this.history[offset + 1] = currentFrame;
            this.history[offset + 2] = frame;
            this.history[offset + 3] = native ?? -1;
            this.history[offset + 4] = samples.length;
            this.history[offset + 5] = first;
            this.history[offset + 6] = crossing;
        }
        this.ordinal++;
        // The first sample of the source's raw output at the threshold is the frame it sounded.
        if (this.found) {
            return true;
        }
        for (let index = 0; index < samples.length; index++) {
            if (Math.abs(samples[index]) >= this.threshold) {
                this.found = true;
                this.port.postMessage({
                    onsetFrame: frame + index,
                    onsetCrossing: { native, index, length: samples.length, threshold: this.threshold },
                });
                break;
            }
        }
        return true;
    }
} registerProcessor('measured-audition-onset', AuditionOnset);`;

const TAP_PROCESSOR_SOURCE = `class AuditionTap extends AudioWorkletProcessor {
    static get parameterDescriptors() { return PHASE_PARAMETERS; }
    clock = createWorkletFrameClock();
    ordinal = 0;
    previousNative = null;
    constructor(options) {
        super();
        this.phaseStart = options.processorOptions?.phaseStart;
    }
    process(inputs, [[output]], { phase }) {
        const frame = advanceWorkletFrameClock(this.clock, currentFrame, output.length);
        const clock = { ordinal: this.ordinal++, raw: currentFrame, native: phaseDate(this, phase, output.length, frame), length: output.length };
        this.port.postMessage({ frame, clock, selected: Array.from(inputs[0]?.[0] ?? []), upstream: Array.from(inputs[1]?.[0] ?? []) });
        return true;
    }
} registerProcessor('measured-audition-tap', AuditionTap);`;

function auditionProcessorSource(pageUrl: string): string {
    const clockUrl = new URL('/src/infra/audioWorklet/workletFrameClock.ts', pageUrl).href;
    return [
        `import { advanceWorkletFrameClock, createWorkletFrameClock } from ${JSON.stringify(clockUrl)};`,
        PHASE_PROCESSOR_SOURCE,
        ONSET_PROCESSOR_SOURCE,
        TAP_PROCESSOR_SOURCE,
    ].join('\n');
}

/** Actual browser software output; this deliberately makes no physical-device claim. */
async function installOutputProbe(page: Page, confirmationId: string) {
    const probeArguments = { id: confirmationId, processorSource: auditionProcessorSource(page.url()) };
    await page.evaluate(async ({ id, processorSource }) => {
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const engineRepository: typeof import('../../src/modules/AudioEngine/repositories/createWebAudioEngine') =
            await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
        const container: typeof import('../../src/infra/di/Container') = await import('/src/infra/di/Container.ts');
        const runtime: typeof import('../../src/modules/AiRuntime/stores') =
            await import('/src/modules/AiRuntime/stores/index.ts');
        const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
            await import('/src/modules/AudioRendering/useCases/index.ts');
        const confirmation = runtime.pendingActionConfirmationStore.value?.confirmations.find(
            (entry) => entry.id === id
        );
        const codec: typeof import('../../src/modules/AiRuntime/useCases/metricGoalStateCodec') =
            await import('/src/modules/AiRuntime/useCases/metricGoalStateCodec.ts');
        // Read the genuine producer's retained addresses, never supply an audition resource.
        const raw = codec.metricGoalStateCodec(confirmation?.approvalSnapshot.metricGoalState);
        if (raw === null) {
            throw new Error('Missing actual measured proof.');
        }
        const proof = raw.proofs.at(-1);
        const target = proof?.preview.targets.find((entry) => entry.targetKind === 'track');
        const retained = rendering.getAgentAuditionPair({
            baselineAddress: target?.audition?.baseline.artifact.contentAddress ?? '',
            previewAddress: target?.audition?.preview.artifact.contentAddress ?? '',
        });
        if (retained === null) {
            throw new Error('The current exact retained pair is unavailable.');
        }
        const { baseline, preview: proposal } = retained;
        const baselineLufs = target?.audition?.baselineIntegratedLoudness;
        const proposedLufs = target?.audition?.previewIntegratedLoudness;
        if (
            baselineLufs?.status !== 'measured' ||
            proposedLufs?.status !== 'measured' ||
            typeof baselineLufs.value !== 'number' ||
            typeof proposedLufs.value !== 'number' ||
            !Number.isFinite(baselineLufs.value) ||
            !Number.isFinite(proposedLufs.value)
        ) {
            throw new Error('Missing genuine finite match figures.');
        }
        const match = Math.min(baselineLufs.value, proposedLufs.value);
        const expectedGains = {
            baseline: 10 ** ((match - baselineLufs.value) / 20),
            preview: 10 ** ((match - proposedLufs.value) / 20),
        };
        const context = audio.readAudioEngine().context;
        // This deterministic fixture uses one known rate; production accepts differing formats.
        if (baseline.sampleRate !== context.sampleRate || proposal.sampleRate !== context.sampleRate) {
            throw new Error('Unexpected software oracle fixture sample rate.');
        }
        const blocks: ProbeBlock[] = [];
        const starts: SourceStart[] = [];
        let armedSide: SourceStart['side'] | null = null;
        let invocation: Invocation | null = null;
        let onsetCrossing: OnsetCrossing | null = null;
        const module = new Blob([processorSource], { type: 'text/javascript' });
        const url = URL.createObjectURL(module);
        try {
            await context.audioWorklet.addModule(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        // Give the worklet eight quanta to come online without waiting for phase before the click.
        const futurePhaseStart = () => Math.ceil((context.currentTime * context.sampleRate) / 128) * 128 + 1024;
        const schedulePhase = (node: AudioWorkletNode, start: number): 'scheduled' | 'unavailable' => {
            try {
                const phase = node.parameters.get('phase');
                if (phase === undefined) {
                    return 'unavailable';
                }
                phase.setValueAtTime(0, start / context.sampleRate);
                phase.linearRampToValueAtTime(0.5, (start + 2 ** 21) / context.sampleRate);
                return 'scheduled';
            } catch {
                return 'unavailable';
            }
        };
        const tapPhaseStart = futurePhaseStart();
        const tap = new AudioWorkletNode(context, 'measured-audition-tap', {
            processorOptions: { phaseStart: tapPhaseStart },
            numberOfInputs: 2,
            numberOfOutputs: 1,
            outputChannelCount: [1],
        });
        const tapPhase = schedulePhase(tap, tapPhaseStart);
        const silentPull = context.createGain();
        silentPull.gain.value = 0;
        audio.readAudioEngine().audioPreviewOutput.connect(tap, 0, 0);
        audio.readAudioEngine().masterAnalyser.connect(tap, 0, 1);
        tap.connect(silentPull);
        silentPull.connect(context.destination);
        tap.port.onmessage = (event: MessageEvent<ProbeBlock>) => {
            if (blocks.length < 2048) {
                blocks.push(event.data);
            }
        };
        let onsetNode: AudioWorkletNode | null = null;
        let onsetFrame: number | null = null;
        let onsetHistory: ((history: OnsetHistory) => void) | null = null;
        let onsetPhase: 'scheduled' | 'unavailable' = 'unavailable';
        const disconnectOnset = () => {
            onsetNode?.disconnect();
            onsetNode = null;
            onsetFrame = null;
            onsetCrossing = null;
            armedSide = null;
        };
        const sideBuffer = (side: 'baseline' | 'preview') => (side === 'baseline' ? baseline : proposal).buffer;
        const firstSoundingIndex = (side: 'baseline' | 'preview') =>
            sideBuffer(side)
                .getChannelData(0)
                .findIndex((sample) => sample !== 0);
        const armOnset = async (side: 'baseline' | 'preview') => {
            disconnectOnset();
            armedSide = side;
            // Half the first sounding sample: an exact-zero test on a tiny first sample turns any sub-sample
            // sliver into a one-frame-early onset, while an integer start reproduces the sample exactly.
            const threshold = Math.abs(sideBuffer(side).getChannelData(0)[firstSoundingIndex(side)]) / 2;
            const phaseStart = futurePhaseStart();
            const capture = side === 'baseline';
            const node = new AudioWorkletNode(context, 'measured-audition-onset', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                processorOptions: { threshold, phaseStart, capture },
            });
            onsetPhase = schedulePhase(node, phaseStart);
            const ready = Promise.withResolvers<void>();
            node.port.onmessage = (
                event: MessageEvent<
                    {
                        ready?: true;
                        onsetFrame?: number;
                        onsetCrossing?: OnsetCrossing;
                        flushed?: true;
                    } & Partial<OnsetHistory>
                >
            ) => {
                if (
                    event.data.flushed &&
                    event.data.rows &&
                    event.data.count !== undefined &&
                    event.data.threshold !== undefined
                ) {
                    onsetHistory?.({ rows: event.data.rows, count: event.data.count, threshold: event.data.threshold });
                }
                if (event.data.ready === true) {
                    ready.resolve();
                    return;
                }
                if (node === onsetNode && event.data.onsetFrame !== undefined) {
                    onsetFrame = event.data.onsetFrame;
                    onsetCrossing = event.data.onsetCrossing ?? null;
                }
            };
            node.connect(silentPull);
            onsetNode = node;
            await ready.promise;
        };
        // A real late pickup: the product's own setup has run, then the main thread stalls before the source
        // starts. The stall is measured on the audio clock, so a starved audio thread cannot shorten it; the
        // wall-clock cap only keeps a stopped clock from hanging the page, and the lag assertion then fails.
        const STALL_WALL_CAP_MS = 1000;
        const stallMainThread = (callTime: number) => {
            const lagFrames = window.__auditionStartLagFrames ?? 0;
            if (lagFrames <= 0) {
                return;
            }
            const until = callTime + lagFrames / context.sampleRate;
            const capped = performance.now() + STALL_WALL_CAP_MS;
            while (context.currentTime < until && performance.now() < capped) {
                // Busy-wait: nothing else may run on the main thread.
            }
        };
        const originalFactory = context.createBufferSource;
        context.createBufferSource = new Proxy(originalFactory, {
            apply(factory, receiver, args) {
                const source: AudioBufferSourceNode = Reflect.apply(factory, receiver, args);
                let gain = 1;
                source.connect = new Proxy(source.connect, {
                    apply(connect, node, connectArgs) {
                        if (connectArgs[0] instanceof GainNode) {
                            gain = connectArgs[0].gain.value;
                        }
                        return Reflect.apply(connect, node, connectArgs);
                    },
                });
                source.start = new Proxy(source.start, {
                    apply(start, node, startArgs) {
                        let side: 'baseline' | 'preview' | null = null;
                        if (source.buffer === baseline.buffer) {
                            side = 'baseline';
                        } else if (source.buffer === proposal.buffer) {
                            side = 'preview';
                        }
                        if (side === null) {
                            return Reflect.apply(start, node, startArgs);
                        }
                        const now = context.currentTime;
                        const startRecord: SourceStart = {
                            accepted: false,
                            side,
                            frame: Math.round(now * context.sampleRate),
                            callTime: now,
                            requestedWhen: typeof startArgs[0] === 'number' ? startArgs[0] : null,
                            gain,
                            expectedGain: expectedGains[side],
                            offset: typeof startArgs[1] === 'number' ? startArgs[1] : 0,
                            duration: typeof startArgs[2] === 'number' ? startArgs[2] : null,
                            frames: source.buffer!.length,
                            expectedFrames: (side === 'baseline' ? baseline : proposal).frameCount,
                        };
                        starts.push(startRecord);
                        if (onsetNode !== null) {
                            source.connect(onsetNode);
                        }
                        stallMainThread(now);
                        const before = Math.round(context.currentTime * context.sampleRate);
                        const result = Reflect.apply(start, node, startArgs);
                        const after = Math.round(context.currentTime * context.sampleRate);
                        startRecord.accepted = true;
                        const [when, offset] = startArgs;
                        invocation = {
                            start: startRecord,
                            buffer: source.buffer,
                            before,
                            after,
                            capturedBlocks: blocks.length,
                            immediate:
                                startArgs.length <= 2 &&
                                (offset === undefined || offset === 0) &&
                                (when === undefined ||
                                    (typeof when === 'number' && Number.isFinite(when) && when >= 0 && when <= now)),
                        };
                        return result;
                    },
                });
                return source;
            },
        });
        let releaseResume = () => {};
        let resumeFrame: number | null = null;
        const gateCuts: { toPreviewOutput: boolean; time: number; calledAt: number; stack: string }[] = [];
        const resumeCalls: { time: number; frame: number; calledAt: number; stack: string }[] = [];
        let releaseGateObserver = () => {};
        const originalResume = context.resume;
        const holdResume = async () => {
            await context.suspend();
            const gate = container.Container.get(engineRepository.AudioEngineInternalsToken).previewProgrammeGate;
            if (!(gate instanceof GainNode)) {
                throw new TypeError('Missing actual programme gate.');
            }
            const originalDisconnect = gate.disconnect;
            gate.disconnect = new Proxy(originalDisconnect, {
                apply(disconnect, receiver, args) {
                    gateCuts.push({
                        toPreviewOutput: args[0] === audio.readAudioEngine().audioPreviewOutput,
                        time: context.currentTime,
                        calledAt: performance.now(),
                        stack: new Error('Programme gate disconnect caller').stack ?? '',
                    });
                    return Reflect.apply(disconnect, receiver, args);
                },
            });
            releaseGateObserver = () => {
                gate.disconnect = originalDisconnect;
            };
            const held = Promise.withResolvers<void>();
            releaseResume = () => {
                context.resume = originalResume;
                releaseGateObserver();
                held.resolve();
            };
            context.resume = new Proxy(originalResume, {
                apply(resume, receiver, args) {
                    const time = context.currentTime;
                    const call = {
                        time,
                        frame: Math.round(time * context.sampleRate),
                        calledAt: performance.now(),
                        stack: new Error('Actual AudioContext resume caller').stack ?? '',
                    };
                    resumeCalls.push(call);
                    resumeFrame ??= call.frame;
                    const resumed: Promise<void> = Reflect.apply(resume, receiver, args);
                    return Promise.all([resumed, held.promise]).then(() => undefined);
                },
            });
        };
        const QUANTUM = 128;
        const PREFIX = 256;
        const FIT_DELAY = 4 * QUANTUM;
        const FIT_BLOCKS = 8;

        type DatedBlock = ProbeBlock & { clock: ProbeBlock['clock'] & { native: number } };

        function hasNativeDate(block: ProbeBlock): block is DatedBlock {
            const { native, ordinal, length } = block.clock;
            return (
                native !== null &&
                Number.isSafeInteger(native) &&
                native % QUANTUM === 0 &&
                Number.isSafeInteger(ordinal) &&
                length === QUANTUM
            );
        }

        function datedWindow(blocks: ProbeBlock[], from: number, until: number): DatedBlock[] | null {
            const index = blocks.findIndex((block) => block.clock.native === from);
            const count = (until - from) / QUANTUM;
            if (index < 0 || blocks.length - index < count) {
                return null;
            }
            const window = blocks.slice(index, index + count);
            const ordinal = window[0].clock.ordinal;
            if (
                window.every(
                    (block, i): block is DatedBlock =>
                        hasNativeDate(block) &&
                        block.clock.native === from + i * QUANTUM &&
                        block.clock.ordinal === ordinal + i
                )
            ) {
                return window;
            }
            return null;
        }

        function matchingPrefix(
            samples: ReadonlyArray<number> | Float32Array,
            index: number,
            prefix: number[],
            gain: number
        ) {
            return prefix.every((expected, i) => Math.fround(samples[index + i] * gain) === expected);
        }

        function sourcePrefixUnique(source: Float32Array, gain: number, prefix: number[], first: number) {
            for (let i = 0; i + PREFIX <= source.length; i++) {
                if (i !== first && matchingPrefix(source, i, prefix, gain)) {
                    return false;
                }
            }
            return true;
        }

        function outputPrefixDates(samples: number[], windowStart: number, prefix: number[]) {
            const dates: number[] = [];
            for (let i = 0; i + prefix.length <= samples.length; i++) {
                if (matchingPrefix(samples, i, prefix, 1)) {
                    dates.push(windowStart + i);
                }
            }
            return dates;
        }

        function onsetAgrees(onset: OnsetCrossing | null, origin: number, source: Float32Array) {
            if (onset === null || onset.native === null) {
                return true;
            }
            const offset = onset.native - origin;
            if (onset.length !== QUANTUM || offset < 0) {
                return false;
            }
            return (
                source.subarray(offset, offset + QUANTUM).findIndex((sample) => Math.abs(sample) >= onset.threshold) ===
                onset.index
            );
        }

        function fitAuditionPcm(
            fitted: ProbeBlock[],
            audioFrame: number,
            startFrame: number,
            expected: Float32Array,
            gain: number
        ): AuditionFit {
            let residual = Infinity;
            let bestShift = 0;
            for (let shift = -256; shift <= 256; shift++) {
                let maximum = 0;
                for (const block of fitted) {
                    for (let index = 0; index < block.selected.length; index++) {
                        const expectedIndex = block.frame - audioFrame + index + shift;
                        maximum = Math.max(
                            maximum,
                            Math.abs(block.selected[index] - (expected[expectedIndex] ?? 0) * gain)
                        );
                    }
                }
                if (maximum < residual || (maximum === residual && Math.abs(shift) < Math.abs(bestShift))) {
                    residual = maximum;
                    bestShift = shift;
                }
            }
            return {
                residual,
                bestShift,
                audioFrame,
                startLagFrames: audioFrame - startFrame,
                count: 1024,
                windowEndFrame: fitted.at(-1)!.frame + QUANTUM,
                outputEnergy: fitted.reduce((sum, block) => sum + block.selected.reduce((n, x) => n + x * x, 0), 0),
                upstreamEnergy: fitted.reduce((sum, block) => sum + block.upstream.reduce((n, x) => n + x * x, 0), 0),
            };
        }

        function ownsStart(invocation: Invocation, side: SourceStart['side'], buffer: AudioBuffer, startCount: number) {
            const { start } = invocation;
            return (
                startCount === 1 &&
                start.accepted &&
                invocation.immediate &&
                start.side === side &&
                invocation.buffer === buffer &&
                start.frames === buffer.length &&
                start.frames === start.expectedFrames &&
                start.gain > 0 &&
                start.gain <= 1 &&
                start.gain === Math.fround(start.expectedGain)
            );
        }

        function invocationBracket(before: number, after: number) {
            return (
                Number.isSafeInteger(before) &&
                Number.isSafeInteger(after) &&
                before >= QUANTUM &&
                before % QUANTUM === 0 &&
                after % QUANTUM === 0 &&
                before <= after &&
                after - before <= QUANTUM
            );
        }

        function lastDate(blocks: ProbeBlock[]) {
            return blocks.findLast(hasNativeDate)?.clock.native ?? -1;
        }

        function dateAuditionPcm(
            blocks: ProbeBlock[],
            invocation: Invocation,
            startCount: number,
            side: SourceStart['side'],
            buffer: AudioBuffer,
            tapScheduled: boolean,
            onset: OnsetCrossing | null
        ): AuditionReference {
            const { start, before, after } = invocation;
            const evidence: ReferenceEvidence = { invocation: [before, after], onset };
            const refused = (reason: string): AuditionReference => ({ status: 'refused', reason, evidence });
            if (!ownsStart(invocation, side, buffer, startCount) || !invocationBracket(before, after)) {
                return refused(
                    'the accepted immediate start does not own the armed retained source or invocation bracket'
                );
            }
            if (!tapScheduled) {
                return refused('the selected-output phase was not scheduled');
            }
            const source = buffer.getChannelData(0);
            const first = source.findIndex((sample) => sample !== 0);
            if (first < 0 || first + PREFIX > source.length || first + PREFIX > FIT_DELAY) {
                return refused('the retained source has no complete early sounding prefix');
            }

            // currentTime bounds plausible origins around the native call and its next render quantum.
            // The whole independently dated search window must have exactly one complete match.
            const searchStart = before - QUANTUM;
            const lastOrigin = after + QUANTUM;
            const searchEnd = Math.ceil((lastOrigin + first + PREFIX) / QUANTUM) * QUANTUM;
            evidence.search = [searchStart, searchEnd];
            const expired =
                blocks.length - invocation.capturedBlocks >= 64 + Math.ceil((before - start.frame) / QUANTUM);
            const pending = (until: number, reason: string): AuditionReference =>
                expired || lastDate(blocks) >= until - QUANTUM ? refused(reason) : { status: 'pending' };
            const window = datedWindow(blocks, searchStart, searchEnd);
            if (window === null) {
                return pending(searchEnd, 'the complete prefix search lacks consecutive admitted native dates');
            }
            if (window.some(({ selected }) => selected.length > 0 && selected.length !== QUANTUM)) {
                return refused('the prefix search contains a partial output quantum');
            }
            const known = Array.from(source.subarray(first, first + PREFIX), (sample) =>
                Math.fround(sample * start.gain)
            );
            if (known[0] === 0 || !sourcePrefixUnique(source, start.gain, known, first)) {
                return refused('the gained prefix is not unique in the retained source');
            }
            const samples = window.flatMap(({ selected }) =>
                selected.length === 0 ? Array<number>(QUANTUM).fill(0) : selected
            );
            const dates = outputPrefixDates(samples, searchStart, known);
            evidence.matches = dates.slice(0, 4);
            if (dates.length !== 1) {
                return refused(dates.length === 0 ? 'the known gained prefix is absent' : 'competing gained prefixes');
            }
            const sound = dates[0];
            const origin = sound - first;
            evidence.firstSound = sound;
            evidence.prefix = [sound, sound + PREFIX];
            if (origin < before || origin > lastOrigin || origin % QUANTUM !== 0) {
                return refused('the dated prefix conflicts with the immediate start');
            }
            const sounded = window.filter(
                ({ clock }) => clock.native < sound + PREFIX && clock.native + QUANTUM > sound
            );
            if (sounded.some(({ selected }) => selected.length !== QUANTUM)) {
                return refused('the prefix contains a missing output quantum');
            }
            if (!onsetAgrees(onset, origin, source)) {
                return refused('independently dated pre-gain input conflicts with the selected output');
            }

            const fitStart = Math.max(origin + FIT_DELAY, searchEnd);
            const fitEnd = fitStart + FIT_BLOCKS * QUANTUM;
            const fit = datedWindow(blocks, fitStart, fitEnd);
            if (fit === null) {
                return pending(fitEnd, 'the fit lacks eight consecutive native output quanta at the source fence');
            }
            evidence.fitted = fit.map(({ clock }) => clock.native);
            if (fit.some(({ selected }) => selected.length !== QUANTUM)) {
                return refused('the fit has a missing or partial PCM quantum');
            }
            const fitted = fit.map((block) => ({ ...block, frame: block.clock.native }));
            return {
                status: 'dated',
                result: fitAuditionPcm(fitted, origin, start.frame, source, start.expectedGain),
                evidence,
            };
        }

        // Failure receipt helpers operate only on copied PCM and observer metadata.
        type Continuation = 'agrees' | 'disagrees' | 'unavailable';
        type Candidate = { block: number; index: number; date: number; continuation: Continuation };
        type ReceiptInput = { start: SourceStart; source: Float32Array; firstExpected: number };
        type OnsetRow = {
            ordinal: number;
            raw: number;
            corrected: number;
            native: number | null;
            length: number;
            firstNonzero: number;
            firstThreshold: number;
        };
        const readOnsetHistory = async () => {
            const node = onsetNode;
            if (node === null) {
                return null;
            }
            const history = await new Promise<OnsetHistory | null>((resolve) => {
                const timer = setTimeout(() => resolve(null), 500);
                onsetHistory = (value) => {
                    clearTimeout(timer);
                    resolve(value);
                };
                node.port.postMessage({ flush: true });
            });
            onsetHistory = null;
            return history;
        };
        const supportsAttribution = (start: SourceStart) =>
            starts.length === 1 &&
            Number.isFinite(start.callTime) &&
            (start.requestedWhen === null ||
                (Number.isFinite(start.requestedWhen) && start.requestedWhen <= start.callTime)) &&
            start.offset === 0 &&
            start.duration === null;
        const countSourcePrefixes = ({ source, firstExpected, start }: ReceiptInput) => {
            if (firstExpected < 0 || firstExpected + 32 > source.length) {
                return 0;
            }
            let count = 0;
            for (let i = 0; i + 32 <= source.length; i++) {
                let matches = true;
                for (let j = 0; j < 32; j++) {
                    if (Math.abs((source[i + j] - source[firstExpected + j]) * start.gain) >= 1e-5) {
                        matches = false;
                        break;
                    }
                }
                if (matches) {
                    count++;
                }
            }
            return count;
        };
        const continuationAt = (
            b: number,
            index: number,
            date: number,
            samples: number[],
            input: ReceiptInput
        ): Continuation => {
            const following = blocks[b + 2];
            if (
                b + 2 >= blocks.length ||
                following.clock.native !== date + 256 ||
                following.clock.ordinal !== blocks[b].clock.ordinal + 2 ||
                following.selected.length !== 128 ||
                input.firstExpected + 256 > input.source.length
            ) {
                return 'unavailable';
            }
            const witness = samples.concat(following.selected).slice(index, index + 256);
            const agrees = witness.every(
                (sample, j) => Math.abs(sample - input.source[input.firstExpected + j] * input.start.gain) < 1e-5
            );
            return agrees ? 'agrees' : 'disagrees';
        };
        const outputCandidatesAt = (b: number, input: ReceiptInput): Candidate[] => {
            const previous = blocks[b - 1];
            const block = blocks[b];
            const next = blocks[b + 1];
            const date = block.clock.native;
            if (
                date === null ||
                previous.clock.native !== date - 128 ||
                next.clock.native !== date + 128 ||
                previous.clock.ordinal + 1 !== block.clock.ordinal ||
                block.clock.ordinal + 1 !== next.clock.ordinal ||
                (previous.selected.length !== 128 && previous.selected.length > 0) ||
                block.selected.length !== 128 ||
                next.selected.length !== 128
            ) {
                return [];
            }
            const previousSamples = previous.selected.length === 0 ? Array(128).fill(0) : previous.selected;
            const samples = previousSamples.concat(block.selected, next.selected);
            const candidates: Candidate[] = [];
            for (let i = 128; i < 256; i++) {
                const soundDate = date + i - 128;
                if (
                    soundDate < input.start.frame ||
                    soundDate > input.start.frame + 4096 ||
                    samples.slice(i - 128, i).some((sample) => Math.abs(sample) > 1e-7)
                ) {
                    continue;
                }
                const matches = samples
                    .slice(i, i + 32)
                    .every(
                        (sample, j) =>
                            Math.abs(sample - input.source[input.firstExpected + j] * input.start.gain) < 1e-5
                    );
                if (matches) {
                    candidates.push({
                        block: b,
                        index: i - 128,
                        date: soundDate,
                        continuation: continuationAt(b, i, date, samples, input),
                    });
                }
            }
            return candidates;
        };
        const findOutputCandidates = (input: ReceiptInput, supportedStart: boolean) => {
            if (
                tapPhase !== 'scheduled' ||
                !supportedStart ||
                input.firstExpected < 0 ||
                input.firstExpected + 32 > input.source.length ||
                input.start.gain <= 0
            ) {
                return [];
            }
            const candidates: Candidate[] = [];
            for (let b = 1; b + 1 < blocks.length; b++) {
                candidates.push(...outputCandidatesAt(b, input));
            }
            return candidates;
        };
        const fitDatesConsecutive = (fitted: ProbeBlock[]) =>
            fitted.every((block, index) => {
                const date = block.clock.native;
                if (date === null || block.selected.length !== 128) {
                    return false;
                }
                if (index === 0) {
                    return true;
                }
                const previous = fitted[index - 1];
                const previousDate = previous.clock.native;
                return (
                    previousDate !== null &&
                    date === previousDate + 128 &&
                    block.clock.ordinal === previous.clock.ordinal + 1
                );
            });
        const assessIndependentFit = (candidate: Candidate | null, fitted: ProbeBlock[], input: ReceiptInput) => {
            if (candidate === null || fitted.length !== 8) {
                return 'not-selected';
            }
            if (!fitDatesConsecutive(fitted)) {
                return 'unavailable';
            }
            const independentOrigin = candidate.date - input.firstExpected;
            const agrees = fitted.every((block) => {
                const date = block.clock.native;
                if (date === null) {
                    return false;
                }
                return block.selected.every((sample, index) => {
                    const expectedIndex = date - independentOrigin + index;
                    return Math.abs(sample - (input.source[expectedIndex] ?? 0) * input.start.gain) < 1e-5;
                });
            });
            return agrees ? 'agrees' : 'disagrees';
        };
        const decodeOnsetRows = (history: OnsetHistory | null) => {
            const rows: OnsetRow[] = [];
            if (history === null) {
                return rows;
            }
            for (let i = 0; i < Math.min(history.count, 512); i++) {
                const offset = ((Math.max(0, history.count - 512) + i) % 512) * 7;
                const [ordinal, raw, corrected, native, length, firstNonzero, firstThreshold] = history.rows.slice(
                    offset,
                    offset + 7
                );
                rows.push({
                    ordinal,
                    raw,
                    corrected,
                    native: native < 0 ? null : native,
                    length,
                    firstNonzero,
                    firstThreshold,
                });
            }
            return rows;
        };
        const correlateOnset = (rows: OnsetRow[], match: Candidate | null, start: SourceStart) => {
            const correlated =
                onsetPhase === 'scheduled' &&
                match !== null &&
                rows.some(
                    (row, i) =>
                        row.native !== null &&
                        row.native <= match.date &&
                        match.date < row.native + 128 &&
                        i > 0 &&
                        i + 1 < rows.length &&
                        rows[i - 1].native === row.native - 128 &&
                        rows[i + 1].native === row.native + 128
                );
            const crossingIndex = rows.findIndex((row) => row.firstThreshold >= 0);
            let nativeCandidateIndex = -1;
            if (match !== null) {
                nativeCandidateIndex = rows.findIndex(
                    (row) => row.native !== null && row.native <= match.date && match.date < row.native + 128
                );
            }
            const tentativeFrame = match === null ? start.frame : blocks[match.block].frame;
            let tentativeIndex = -1;
            if (rows.length > 0) {
                tentativeIndex = rows.reduce(
                    (best, row, index) =>
                        Math.abs(row.corrected - tentativeFrame) < Math.abs(rows[best].corrected - tentativeFrame)
                            ? index
                            : best,
                    0
                );
            }
            const candidateIndex = correlated ? nativeCandidateIndex : tentativeIndex;
            const retainedRows = rows.filter(
                (_, index) =>
                    (Math.abs(index - crossingIndex) <= 1 && crossingIndex >= 0) ||
                    (Math.abs(index - candidateIndex) <= (correlated ? 1 : 2) && candidateIndex >= 0)
            );
            return { correlated, tentativeFrame, rows: retainedRows };
        };
        const expectedRanges = (
            fitted: ProbeBlock[],
            source: Float32Array,
            origin: number | null,
            clock: 'frame' | 'native',
            margin: number
        ) => {
            const spans: { from: number; to: number }[] = [];
            let complete = origin !== null;
            if (origin !== null) {
                for (const block of fitted) {
                    const date = clock === 'frame' ? block.frame : block.clock.native;
                    if (date === null || !Number.isSafeInteger(date) || block.selected.length > 128) {
                        complete = false;
                        continue;
                    }
                    if (block.selected.length === 0) {
                        continue;
                    }
                    const from = Math.max(0, Math.min(source.length, date - origin - margin));
                    const to = Math.max(0, Math.min(source.length, date - origin + block.selected.length + margin));
                    if (from < to) {
                        spans.push({ from, to });
                    }
                }
            }
            spans.sort((a, b) => a.from - b.from);
            const merged: { from: number; to: number }[] = [];
            for (const span of spans) {
                const previous = merged.at(-1);
                if (previous !== undefined && span.from <= previous.to) {
                    previous.to = Math.max(previous.to, span.to);
                } else {
                    merged.push({ from: span.from, to: span.to });
                }
            }
            return {
                complete,
                ranges: merged.map(({ from, to }) => ({ from, samples: Array.from(source.subarray(from, to)) })),
            };
        };
        const receiptOperands = (
            candidate: Candidate | null,
            fitted: ProbeBlock[],
            input: ReceiptInput,
            origin: number | null
        ) => {
            const nearbyFrame = onsetFrame ?? input.start.frame;
            const nearbyIndex = blocks.findIndex((block) => block.frame + block.clock.length > nearbyFrame);
            const nearbyStart = nearbyIndex < 0 ? Math.max(0, blocks.length - 3) : Math.max(0, nearbyIndex - 1);
            let neighborBlocks = blocks.slice(nearbyStart, nearbyStart + 4);
            if (candidate !== null) {
                neighborBlocks = blocks.slice(candidate.block - 1, candidate.block + 3);
            }
            const neighbors = neighborBlocks.map(({ frame, clock, selected }) => ({ frame, clock, selected }));
            const fitPcm = fitted.map(({ frame, clock, selected }) => ({ frame, clock, selected }));
            const independentOrigin = candidate === null ? null : candidate.date - input.firstExpected;
            const original = expectedRanges(fitted, input.source, origin, 'frame', 256);
            const independent = expectedRanges(fitted, input.source, independentOrigin, 'native', 0);
            return {
                neighbors,
                fitted: fitPcm,
                expectedFit: original.ranges,
                expectedFitComplete: original.complete,
                independentExpectedFit: independent.ranges,
                independentExpectedFitComplete: independent.complete,
            };
        };
        const attributionLimitation = (
            supported: boolean,
            candidate: Candidate | null,
            fitEvidence: string,
            match: Candidate | null
        ) => {
            if (starts.length !== 1) {
                return 'unavailable: multiple source starts';
            }
            if (!supported) {
                return 'unavailable: scheduled, offset, or duration-limited source start';
            }
            if (candidate?.continuation === 'disagrees' || fitEvidence === 'disagrees') {
                return 'unavailable: output disagrees with retained source';
            }
            if (candidate?.continuation === 'unavailable' || fitEvidence === 'unavailable') {
                return 'unavailable: independently dated continuation or fit is incomplete';
            }
            if (match === null) {
                return 'unavailable: ambiguous, truncated, interfered, or unadmitted phase';
            }
            return null;
        };
        const admitCandidate = (candidate: Candidate | null, fitEvidence: string) => {
            if (candidate === null || candidate.continuation !== 'agrees') {
                return null;
            }
            if (fitEvidence !== 'not-selected' && fitEvidence !== 'agrees') {
                return null;
            }
            return candidate;
        };
        const reference = (): AuditionReference => {
            if (invocation === null || armedSide === null) {
                return { status: 'pending' };
            }
            return dateAuditionPcm(
                blocks,
                invocation,
                starts.length,
                armedSide,
                sideBuffer(armedSide),
                tapPhase === 'scheduled',
                onsetCrossing
            );
        };
        const buildFailureReceipt = (start: SourceStart, history: OnsetHistory | null) => {
            const supportedStart = supportsAttribution(start);
            const firstExpected = firstSoundingIndex(start.side);
            const source = sideBuffer(start.side).getChannelData(0);
            const input = { start, source, firstExpected };
            const origin = onsetFrame === null || firstExpected < 0 ? null : onsetFrame - firstExpected;
            const fitted = origin === null ? [] : blocks.filter((block) => block.frame >= origin + 512).slice(0, 8);
            let result: AuditionFit | null = null;
            if (origin !== null && fitted.length === 8) {
                result = fitAuditionPcm(fitted, origin, start.frame, source, start.expectedGain);
            }
            const expectedPrefix = firstExpected >= 0 ? Array.from(source.subarray(0, firstExpected + 256)) : [];
            const matches = findOutputCandidates(input, supportedStart);
            const sourceMatches = countSourcePrefixes(input);
            const candidate = matches.length === 1 && sourceMatches === 1 ? matches[0] : null;
            const fitEvidence = assessIndependentFit(candidate, fitted, input);
            const match = admitCandidate(candidate, fitEvidence);
            const onset = correlateOnset(decodeOnsetRows(history), match, start);
            const operands = receiptOperands(candidate, fitted, input, origin);
            const limitation = attributionLimitation(supportedStart, candidate, fitEvidence, match);
            return {
                observation: 'selected output and onset input; source first sound inferred only by a unique PCM match',
                start,
                onsetFrame,
                result,
                reference: reference(),
                firstExpected,
                expectedPrefix,
                ...operands,
                phase: { tap: tapPhase, onset: onsetPhase },
                onset: {
                    threshold: history?.threshold ?? null,
                    correlated: onset.correlated,
                    candidateAlignment: onset.correlated ? 'native' : 'tentative corrected-label proximity',
                    tentativeFrame: onset.tentativeFrame,
                    rows: onset.rows,
                },
                inference: {
                    match,
                    sourceMatches,
                    outputMatches: matches.length,
                    continuation: candidate?.continuation ?? 'unavailable',
                    fitEvidence,
                    firstSound: match?.date ?? null,
                    limitation,
                },
            };
        };
        window.measuredAuditionProbe = {
            blocks,
            starts,
            armOnset,
            holdResume,
            releaseResume: () => releaseResume(),
            resumeFrame: () => resumeFrame,
            gateCuts: () => gateCuts,
            resumeCalls: () => resumeCalls,
            reset: () => {
                disconnectOnset();
                blocks.length = 0;
                starts.length = 0;
                invocation = null;
            },
            close: () => {
                context.resume = originalResume;
                releaseGateObserver();
                releaseResume();
                context.createBufferSource = originalFactory;
                disconnectOnset();
                audio.readAudioEngine().audioPreviewOutput.disconnect(tap);
                audio.readAudioEngine().masterAnalyser.disconnect(tap);
                tap.disconnect();
                silentPull.disconnect();
                tap.port.close();
            },
            failureReceipt: async () => {
                const start = starts.at(-1);
                if (start === undefined || start.side !== 'baseline' || !start.accepted) {
                    return null;
                }
                const history = await readOnsetHistory();
                return buildFailureReceipt(start, history);
            },
            residual: reference,
            boundaryControls: (origin) => {
                const admitted = invocation;
                const side = armedSide;
                if (admitted === null || side === null) {
                    throw new Error('Boundary controls require an admitted source.');
                }
                const run = (before: number, after: number) =>
                    dateAuditionPcm(
                        blocks,
                        { ...admitted, before, after },
                        starts.length,
                        side,
                        sideBuffer(side),
                        tapPhase === 'scheduled',
                        onsetCrossing
                    );
                return {
                    upper: run(origin - 2 * QUANTUM, origin - QUANTUM),
                    earliest: run(origin, origin + QUANTUM),
                    outside: run(origin + QUANTUM, origin + 2 * QUANTUM),
                };
            },
        };
    }, probeArguments);
}

test('the audition onset tap reads a sub-sample start at its first sounding frame', async ({ page }) => {
    await page.goto('/');
    const onsets = await page.evaluate(async (processorSource) => {
        const sampleRate = 48_000;
        const startFrame = 1000;
        const coefficient = 5.195439e-5;
        const data = Float32Array.from({ length: 64 }, (_, index) => coefficient * index * index);
        const half = data[1] / 2;
        const negativeFirst = Float32Array.from({ length: 64 }, (_, index) =>
            index < 4 ? -coefficient * index * index : coefficient * index * index
        );
        const riseDipRise = Float32Array.from({ length: 300 }, (_, index) => {
            if (index >= 1 && index <= 10) {
                return coefficient * index * index;
            }
            if (index >= 200 && index <= 210) {
                return coefficient * (index - 199) * (index - 199);
            }
            return 0;
        });
        // Every onset the tap posts, in order; a repeat after the first is a defect.
        const renderOnsets = async (data: Float32Array<ArrayBuffer>, epsilon: number, threshold: number) => {
            const context = new OfflineAudioContext(1, 4096, sampleRate);
            const url = URL.createObjectURL(new Blob([processorSource], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const buffer = context.createBuffer(1, data.length, sampleRate);
            buffer.copyToChannel(data, 0);
            const source = context.createBufferSource();
            source.buffer = buffer;
            const node = new AudioWorkletNode(context, 'measured-audition-onset', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                processorOptions: { threshold },
            });
            const onsetFrames: number[] = [];
            const flushed = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('The onset tap never answered the flush.')), 10_000);
                node.port.onmessage = (event: MessageEvent<{ ready?: true; onsetFrame?: number; flushed?: true }>) => {
                    if (event.data.onsetFrame !== undefined) {
                        onsetFrames.push(event.data.onsetFrame);
                    }
                    if (event.data.flushed) {
                        clearTimeout(timer);
                        resolve();
                    }
                };
            });
            source.connect(node);
            node.connect(context.destination);
            source.start((startFrame - epsilon) / sampleRate);
            await context.startRendering();
            node.port.postMessage({ flush: true });
            await flushed;
            return onsetFrames;
        };
        return {
            integer: await renderOnsets(data, 0, half),
            subSampleExactZero: await renderOnsets(data, 1e-6, Number.MIN_VALUE),
            subSampleHalf: await renderOnsets(data, 1e-6, half),
            quarterFrameHalf: await renderOnsets(data, 0.25, half),
            negativeFirstSample: await renderOnsets(negativeFirst, 0, Math.abs(negativeFirst[1]) / 2),
            riseDipRise: await renderOnsets(riseDipRise, 0, riseDipRise[1] / 2),
        };
    }, auditionProcessorSource(page.url()));
    expect(onsets.integer, 'an integer start reads its first sounding frame once').toEqual([1001]);
    expect(
        onsets.subSampleExactZero,
        'control: an exact-zero threshold reads a sub-sample sliver one frame early'
    ).toEqual([1000]);
    expect(
        onsets.subSampleHalf,
        'a sub-sample start under the half threshold reads its first sounding frame once'
    ).toEqual([1001]);
    expect(
        onsets.quarterFrameHalf,
        'a quarter-frame start under the half threshold reads its first sounding frame once'
    ).toEqual([1001]);
    expect(onsets.negativeFirstSample, 'a negative first sounding sample is read by magnitude').toEqual([1001]);
    expect(onsets.riseDipRise, 'a signal that dips below the threshold and rises again reports one onset').toEqual([
        1001,
    ]);
});

test('audition witnesses date repeated worklet frame observations independently', async ({ page }) => {
    await page.goto('/');
    // Shadow the observed frame at separate quanta while Chromium renders the real PCM.
    const injectRepeats = `
        let currentFrame;
        function registerProcessor(name, Processor) {
            const repeatAt = name === 'measured-audition-onset' ? 256 : 384;
            globalThis.registerProcessor(name, class extends Processor {
                previousFrame;
                process(...args) {
                    const frame = globalThis.currentFrame;
                    currentFrame = frame;
                    if (frame === repeatAt) {
                        currentFrame = this.previousFrame;
                        this.port.postMessage({ repeat: [frame, currentFrame] });
                    }
                    this.previousFrame = frame;
                    return super.process(...args);
                }
            });
        }
    `;
    const observed = await page.evaluate(
        async ({ injectRepeats, processorSource }) => {
            const sampleRate = 48_000;
            const context = new OfflineAudioContext(1, 768, sampleRate);
            const url = URL.createObjectURL(new Blob([injectRepeats, processorSource], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(url);
            } finally {
                URL.revokeObjectURL(url);
            }
            const outputOptions = { numberOfOutputs: 1, outputChannelCount: [1] };
            const onset = new AudioWorkletNode(context, 'measured-audition-onset', {
                ...outputOptions,
                numberOfInputs: 1,
                processorOptions: { threshold: 0.25 },
            });
            const tap = new AudioWorkletNode(context, 'measured-audition-tap', { ...outputOptions, numberOfInputs: 2 });
            const onsetFound = Promise.withResolvers<number>();
            const tapFound = Promise.withResolvers<number>();
            const repeats: number[][] = [];
            onset.port.onmessage = ({ data }: MessageEvent<{ repeat?: number[]; onsetFrame?: number }>) => {
                if (data.repeat !== undefined) {
                    repeats.push(data.repeat);
                }
                if (data.onsetFrame !== undefined) {
                    onsetFound.resolve(data.onsetFrame);
                }
            };
            tap.port.onmessage = ({ data }: MessageEvent<Partial<ProbeBlock> & { repeat?: number[] }>) => {
                if (data.repeat !== undefined) {
                    repeats.push(data.repeat);
                }
                if (data.selected?.[1] === 1 && data.frame !== undefined) {
                    tapFound.resolve(data.frame);
                }
            };
            const source = context.createBufferSource();
            source.buffer = context.createBuffer(1, 256, sampleRate);
            const samples = source.buffer.getChannelData(0);
            samples[1] = 0.5;
            samples[129] = 1;
            source.connect(onset).connect(context.destination);
            source.connect(tap).connect(context.destination);
            source.start(256 / sampleRate);
            await context.startRendering();
            const [onsetFrame, tapFrame] = await Promise.all([onsetFound.promise, tapFound.promise]);
            return { repeats, onsetFrame, tapFrame };
        },
        { injectRepeats, processorSource: auditionProcessorSource(page.url()) }
    );
    expect(observed.repeats).toEqual(
        expect.arrayContaining([
            [256, 128],
            [384, 256],
        ])
    );
    expect(observed.onsetFrame).toBe(257);
    expect(observed.tapFrame).toBe(384);
});

test('auditions one genuine retained measured request before Confirm without project or PCM mutation', async ({
    page,
}) => {
    test.setTimeout(240_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    const subjects = await page.evaluate(async () => {
        const command: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const drumsId = crypto.randomUUID();
        const bassId = crypto.randomUUID();
        const deviceId = crypto.randomUUID();
        const trimId = crypto.randomUUID();
        const sectionId = crypto.randomUUID();
        for (const [id, name, gain] of [
            [drumsId, 'Drums', 0.8],
            [bassId, 'Bass', 0.4],
        ] as const) {
            await command.executeAppAction({ type: 'addTrack', payload: { id, name, kind: 'audio' } });
            const arrangement: typeof import('../../src/modules/Arrangement/stores') =
                await import('/src/modules/Arrangement/stores/index.ts');
            const currentTrack = arrangement.trackStore.value?.tracks.find((track) => track.id === id);
            if (currentTrack === undefined) {
                throw new Error('Missing the genuine seeded track.');
            }
            const expectedGain = currentTrack.gain;
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: id, gain, expectedGain },
            });
            const updatedTrack = arrangement.trackStore.value?.tracks.find((track) => track.id === id);
            if (updatedTrack?.gain !== gain) {
                throw new Error('The typed gain action did not update the genuine track.');
            }
            const rate = 48_000;
            const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: rate, length: rate * 2 });
            for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                const samples = buffer.getChannelData(channel);
                for (let frame = 0; frame < samples.length; frame++) {
                    const seconds = frame / rate;
                    const envelope = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.73 * seconds);
                    samples[frame] = 0.2 * envelope * Math.sin(2 * Math.PI * (550 * seconds + 180 * seconds * seconds));
                }
            }
            const audioBufferId = audio.cacheAudioBuffer({ buffer });
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    trackId: id,
                    name: `${name} sine`,
                    type: 'audio',
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId,
                },
            });
        }
        await command.executeAppAction({
            type: 'addDevice',
            payload: { trackId: drumsId, deviceId, deviceType: 'builtin-gain' },
        });
        await command.executeAppAction({
            type: 'addSection',
            payload: { sectionId, name: 'Chorus', startBeat: 0, endBeat: 4 },
        });
        await command.executeAppAction({
            type: 'addDevice',
            payload: { trackId: drumsId, deviceId: trimId, deviceType: 'builtin-gain' },
        });
        const transport: typeof import('../../src/modules/Transport/useCases') =
            await import('/src/modules/Transport/useCases/index.ts');
        transport.setLoopRegion(0, 4);
        crdt.settlePendingProjectWritesAndCaptureRevision();
        return { drumsId, bassId, deviceId, trimId, sectionId };
    });
    const initialFixture = await fixtureState(page, subjects);
    const initialPcm = (await projectTruth(page)).pcm;
    expect(initialFixture.levels).toEqual([0, 0]);
    expect(initialFixture.tracks.map((track) => track.gain)).toEqual([0.8, 0.4]);
    // New-project clear deliberately leaves session Undo unowned. Open the
    // actual saved project before measured work, through normal reconciliation.
    expect(
        await page.evaluate(async () => {
            const project: typeof import('../../src/modules/Project/useCases') =
                await import('/src/modules/Project/useCases/index.ts');
            return project.saveProject();
        })
    ).toBe(true);
    await page.reload();
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const stores: typeof import('../../src/modules/Project/stores') =
                        await import('/src/modules/Project/stores/index.ts');
                    const project: typeof import('../../src/modules/Project/useCases') =
                        await import('/src/modules/Project/useCases/index.ts');
                    const state = stores.projectStore.value;
                    return {
                        projectId: state?.projectId,
                        initialized: state?.initialized,
                        loading: state?.loading,
                        owner: project.getDurableProjectOwnerId(),
                    };
                }),
            { timeout: 30_000 }
        )
        .toEqual({
            projectId: initialFixture.projectId,
            initialized: true,
            loading: false,
            owner: initialFixture.projectId,
        });
    expect(await fixtureState(page, subjects)).toEqual(initialFixture);
    expect((await projectTruth(page)).pcm).toEqual(initialPcm);
    const initialOpen = await page.evaluate(async () => {
        const project: typeof import('../../src/modules/Project/stores') =
            await import('/src/modules/Project/stores/index.ts');
        const command: typeof import('../../src/modules/Command/stores') =
            await import('/src/modules/Command/stores/index.ts');
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
            await import('/src/modules/AudioRendering/useCases/index.ts');
        return {
            project: project.projectStore.value,
            undo: command.undoHistoryStore.value,
            mirror: window.sessionStorage.getItem('sourdaw-undo-session'),
            witness: crdt.captureDurableDocumentWitness(),
            retained: rendering.getAgentMeasurementArtifacts().length,
        };
    });
    expect(initialOpen.retained).toBe(0);
    await test.info().attach('initial-normally-opened-project', {
        body: JSON.stringify(initialOpen),
        contentType: 'application/json',
    });
    const egress: string[] = [];
    page.on('request', (request) => {
        if (request.method() !== 'POST') {
            return;
        }
        const contentType = request.headers()['content-type'] ?? '';
        if (/audio|octet-stream|multipart/i.test(contentType)) {
            egress.push(`${request.url()} ${contentType}`);
        }
    });
    const provider = await startScriptedToolProvider((request, turn) => {
        if (turn === 0) {
            return [comparisonIntake(request, subjects.drumsId, subjects.bassId)];
        }
        if (turn === 1) {
            return [
                {
                    id: 'audition-discovery',
                    name: 'agent_catalog_discover',
                    arguments: { category: 'command', names: ['setDeviceParameter'] },
                },
            ];
        }
        if (turn === 3) {
            // The held comparative proposal's measurement step offers the measurement tool alone. A
            // live master read witnesses the step without proving the unapplied preview.
            expect(request.tools.map((tool) => tool.function.name)).toEqual(['analysis_measure']);
            return [
                {
                    id: 'audition-step-measurement',
                    name: 'analysis_measure',
                    arguments: { scope: { kind: 'master' }, range: { startBeat: 0, endBeat: 4 } },
                },
            ];
        }
        expect(turn).toBe(2);
        return [
            {
                id: 'audition-proposal',
                name: 'command_batch_propose',
                arguments: {
                    commands: [
                        {
                            name: 'setDeviceParameter',
                            arguments: {
                                deviceId: subjects.deviceId,
                                paramId: 'gain-level',
                                value: 20 * Math.log10(0.5) + 1,
                            },
                        },
                        {
                            name: 'setDeviceParameter',
                            arguments: { deviceId: subjects.trimId, paramId: 'gain-level', value: -1 },
                        },
                    ],
                    plan: {
                        semantic: { classification: 'complex', uncertainty: [] },
                        objective: PROMPT,
                        constraints: ['Require compatible measured proof.'],
                        scope: {
                            targetIds: [subjects.deviceId, subjects.trimId, 'gain-level', subjects.drumsId],
                            targetRanges: [],
                            protectedTargetIds: [],
                            protectedRanges: [],
                        },
                        capabilityIds: [],
                        assetIds: [],
                        alternatives: [],
                        validationStrategy: ['Verify the actual measured preview.'],
                        stoppingConditions: ['Do not apply without measured proof.'],
                    },
                },
            },
        ];
    });
    const failureState: { baselineFailure: boolean } = { baselineFailure: false };
    const cleanupAfterFailure = async (cleanup: () => Promise<unknown>) => {
        try {
            await cleanup();
        } catch (error) {
            if (!failureState.baselineFailure) {
                throw error;
            }
        }
    };
    const attachFailureReceipt = async (error: unknown): Promise<void> => {
        try {
            const receipt = await page.evaluate(() => window.measuredAuditionProbe?.failureReceipt());
            if (receipt !== null && receipt !== undefined) {
                await test.info().attach('measured-audition-baseline-failure.json', {
                    contentType: 'application/json',
                    body: JSON.stringify({ receipt, error: String(error) }),
                });
            }
        } catch {
            test.info().annotations.push({
                type: 'audition-receipt',
                description: 'Failure receipt extraction or attachment was unavailable.',
            });
        }
    };
    try {
        await admitLoopbackProvider(page, provider);
        await page.getByTestId('transport-metronome').click();
        await page.getByTestId('transport-play').click();
        await expect
            .poll(() =>
                page.evaluate(async () => {
                    const transport: typeof import('../../src/modules/Transport/stores') =
                        await import('/src/modules/Transport/stores/index.ts');
                    return transport.transportStore.value?.isPlaying && transport.playheadPositionRef.current > 0;
                })
            )
            .toBe(true);
        const beforeRequest = await projectTruth(page);
        await page.getByTestId('prompt-input').fill(PROMPT);
        await page.getByTestId('prompt-input').press('Enter');
        await expect(page.getByText('Changes awaiting review', { exact: true })).toBeVisible({ timeout: 45_000 });
        await page.getByRole('button', { name: 'Review in Agent' }).click();
        const confirm = page.getByRole('button', { name: 'Confirm agent actions' });
        await expect(confirm).toBeVisible();
        await expect(confirm).toBeDisabled();
        expect(await projectTruth(page)).toEqual(beforeRequest);
        await page.getByRole('button', { name: 'Re-preview agent actions', exact: true }).click();
        await expect(confirm).toBeEnabled({ timeout: 60_000 });
        const comparison = page.getByRole('region', { name: 'Measured audio comparison' });
        await expect(comparison).toHaveCount(1);
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        const current = await page.evaluate(async () => {
            const stores: typeof import('../../src/modules/AiRuntime/stores') =
                await import('/src/modules/AiRuntime/stores/index.ts');
            const current = stores.pendingActionConfirmationStore.value?.confirmations.findLast(
                (entry) => entry.status === 'proposed'
            );
            if (current === undefined) {
                throw new Error('Missing real re-preview confirmation.');
            }
            const receipts = stores.agentRunStore.value?.runs.find((run) => run.runId === current.runId)?.plan
                ?.applicationToolReceipts;
            if (
                !receipts?.some(
                    (entry) =>
                        entry.status === 'success' &&
                        entry.toolName === 'analysis.measure' &&
                        entry.origin === 'application-verification'
                )
            ) {
                throw new Error('No genuine application preview receipt.');
            }
            return { id: current.id };
        });
        expect(await projectTruth(page)).toEqual(beforeRequest);
        await installOutputProbe(page, current.id);
        const beforeAudition = await projectTruth(page);
        expect(beforeAudition).toEqual(beforeRequest);
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        const clockBefore = await page.evaluate(async () => {
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return { beat: transport.playheadPositionRef.current, wraps: transport.playheadWrapCountRef.current };
        });
        try {
            for (const [passIndex, side] of (['Baseline', 'Proposal', 'Baseline'] as const).entries()) {
                try {
                    // A source the main thread starts late must still be measured from where it sounds.
                    const injectedLag = passIndex === 2 ? 1500 : 0;
                    await page.evaluate((lag) => {
                        window.__auditionStartLagFrames = lag;
                    }, injectedLag);
                    const seamFrame = await awaitSoundingPassFirstHalf(page);
                    const armedSide: 'baseline' | 'preview' = side === 'Baseline' ? 'baseline' : 'preview';
                    await page.evaluate(async (armedSide: 'baseline' | 'preview') => {
                        window.measuredAuditionProbe?.reset();
                        await window.measuredAuditionProbe?.armOnset(armedSide);
                    }, armedSide);
                    await comparison.getByRole('button', { name: side, exact: true }).click();
                    await expect(comparison.getByRole('status')).toHaveText(
                        side === 'Baseline' ? 'Playing baseline' : 'Playing proposal'
                    );
                    await expect
                        .poll(() => page.evaluate(() => window.measuredAuditionProbe?.residual().status))
                        .toMatch(/^(dated|refused)$/);
                    const observed = await page.evaluate(() => {
                        const probe = window.measuredAuditionProbe;
                        return { reference: probe?.residual(), starts: probe?.starts };
                    });
                    if (observed.reference?.status !== 'dated') {
                        throw new Error(`Audition PCM date refused. ${JSON.stringify(observed.reference)}`);
                    }
                    const result = observed.reference.result;
                    expect(observed.starts).toHaveLength(1);
                    expectProductStart(observed.starts?.[0], side === 'Baseline' ? 'baseline' : 'preview');
                    expect(result.outputEnergy).toBeGreaterThan(0);
                    // The programme window was read inside the pass already scheduled before the click.
                    expect(result.windowEndFrame).toBeLessThanOrEqual(seamFrame);
                    expect(result.upstreamEnergy).toBeGreaterThan(0);
                    expect(result.residual).toBeLessThan(0.00001);
                    expect(result.bestShift).toBe(0);
                    if (passIndex === 2) {
                        await expect
                            .poll(async () =>
                                page.evaluate((origin) => {
                                    const controls = window.measuredAuditionProbe?.boundaryControls(origin);
                                    return (
                                        controls !== undefined &&
                                        Object.values(controls).every((item) => item.status !== 'pending')
                                    );
                                }, result.audioFrame)
                            )
                            .toBe(true);
                        const controls = await page.evaluate(
                            (origin) => window.measuredAuditionProbe?.boundaryControls(origin),
                            result.audioFrame
                        );
                        const upper = expectBoundaryFit(controls?.upper, result.audioFrame);
                        expectBoundaryFit(controls?.earliest, result.audioFrame);
                        expect(upper.prefix).toEqual([result.audioFrame + 1, result.audioFrame + 257]);
                        if (controls?.outside.status !== 'refused') {
                            throw new Error(`Outside boundary was not refused: ${JSON.stringify(controls?.outside)}`);
                        }
                        expect(controls.outside.reason).toBe('the dated prefix conflicts with the immediate start');
                    }
                    expect(
                        result.startLagFrames,
                        `the source sounded ${injectedLag} frames after the product's start call`
                    ).toBeGreaterThanOrEqual(injectedLag);
                    expect(await projectTruth(page)).toEqual(beforeAudition);
                } catch (error) {
                    if (side === 'Baseline') {
                        failureState.baselineFailure = true;
                        await attachFailureReceipt(error);
                    }
                    throw error;
                }
            }
        } finally {
            await cleanupAfterFailure(() =>
                page.evaluate(() => {
                    window.__auditionStartLagFrames = 0;
                })
            );
        }
        const groups = comparison.locator('..').getByRole('checkbox', { name: /^Include group / });
        await expect(groups).toHaveCount(2);
        await groups.nth(1).uncheck();
        await expect(comparison.getByRole('button', { name: 'Proposal', exact: true })).toBeDisabled();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        await groups.nth(1).check();
        await expect(comparison.getByRole('button', { name: 'Baseline', exact: true })).toBeEnabled();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        // Resume is genuinely invoked in the click, but its completion is held.
        // This observes the gate cut before the actual invocation and real software silence
        // while upstream programme/metronome continue, then cancels by selection.
        const heldSeamFrame = await awaitSoundingPassFirstHalf(page);
        await page.evaluate(async () => {
            await window.measuredAuditionProbe?.holdResume();
            window.measuredAuditionProbe?.reset();
        });
        await comparison.getByRole('button', { name: 'Baseline', exact: true }).click();
        await expect(comparison.getByRole('status')).toHaveText('Preparing comparison…');
        await expect
            .poll(() =>
                page.evaluate(() => {
                    const probe = window.measuredAuditionProbe;
                    if (probe === undefined) {
                        return 0;
                    }
                    const frame = probe.resumeFrame();
                    if (frame === null) {
                        return 0;
                    }
                    return probe.blocks.filter((block) => block.frame >= frame).length;
                })
            )
            .toBeGreaterThanOrEqual(8);
        const pending = await page.evaluate(() => ({
            frame: window.measuredAuditionProbe?.resumeFrame(),
            cuts: window.measuredAuditionProbe?.gateCuts(),
            resumeCalls: window.measuredAuditionProbe?.resumeCalls(),
            starts: window.measuredAuditionProbe?.starts.length,
            blocks: window.measuredAuditionProbe?.blocks
                .filter((block) => block.frame >= (window.measuredAuditionProbe?.resumeFrame() ?? Infinity))
                .slice(0, 8)
                .map((block) => ({
                    frame: block.frame,
                    // With the programme cut and no source started, nothing feeds the listening
                    // output, so its tap input carries zero channels: silence, read as a 0 peak.
                    // https://webaudio.github.io/web-audio-api/#dom-audioworkletprocesscallback-inputs
                    selected: Math.max(0, ...block.selected.map(Math.abs)),
                    upstream: block.upstream.reduce((sum, x) => sum + x * x, 0),
                })),
        }));
        await test.info().attach('first-resumed-programme-gate', {
            body: JSON.stringify(pending),
            contentType: 'application/json',
        });
        // The gate is the programme's edge into the listening output. A disconnect is a control
        // message the rendering loop runs before the next quantum it renders, so one made while the
        // context is still suspended on the resume frame closes that frame's first sample:
        // https://webaudio.github.io/web-audio-api/#rendering-loop
        const firstResume = pending.resumeCalls?.[0];
        const cut = pending.cuts?.[0];
        if (firstResume === undefined || cut === undefined) {
            throw new Error('Missing actual gate/resume calls.');
        }
        expect(cut.toPreviewOutput).toBe(true);
        expect(cut.time).toBe(firstResume.time);
        expect(cut.calledAt).toBeLessThan(firstResume.calledAt);
        expect(cut.stack).toContain('beginExclusiveAudioPreviewIntent');
        expect(firstResume.stack).toContain('prepareSource');
        expect(pending.starts).toBe(0);
        expect(pending.blocks?.map((block) => block.frame)).toEqual(
            Array.from({ length: 8 }, (_, index) => firstResume.frame + index * 128)
        );
        expect(pending.blocks?.every((block) => block.selected === 0)).toBe(true);
        expect(firstResume.frame + 8 * 128).toBeLessThanOrEqual(heldSeamFrame);
        expect(pending.blocks?.every((block) => block.upstream > 0)).toBe(true);
        await groups.nth(1).uncheck();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        await page.evaluate(() => window.measuredAuditionProbe?.releaseResume());
        await groups.nth(1).check();
        await expect(comparison.getByRole('status')).toHaveText('Stopped');
        expect(await page.evaluate(() => window.measuredAuditionProbe?.starts.length)).toBe(0);
        const clockAfter = await page.evaluate(async () => {
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return {
                beat: transport.playheadPositionRef.current,
                wraps: transport.playheadWrapCountRef.current,
                playing: transport.transportStore.value?.isPlaying,
            };
        });
        expect(clockAfter.playing).toBe(true);
        expect(clockAfter.wraps * 4 + clockAfter.beat).toBeGreaterThan(clockBefore.wraps * 4 + clockBefore.beat);
        expect(await projectTruth(page)).toEqual(beforeAudition);
        await page.evaluate(() => window.measuredAuditionProbe?.close());
        await confirm.click();
        const levels = () =>
            page.evaluate(async ({ deviceId, trimId }) => {
                const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
                    await import('/src/modules/Arrangement/useCases/index.ts');
                return [deviceId, trimId].map((id) => arrangement.getEligibleDeviceParameterValues(id)?.['gain-level']);
            }, subjects);
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        await page.getByTestId('transport-stop').click();
        await page.getByTestId('transport-undo').click();
        await expect.poll(levels).toEqual([0, 0]);
        await page.getByTestId('transport-redo').click();
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect(
            await page.evaluate(async () => {
                const project: typeof import('../../src/modules/Project/useCases') =
                    await import('/src/modules/Project/useCases/index.ts');
                return project.saveProject();
            })
        ).toBe(true);
        await page.reload();
        await expect(page.getByTestId('transport-play')).toBeVisible({ timeout: 45_000 });
        await expect.poll(levels).toEqual([20 * Math.log10(0.5) + 1, -1]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        const afterReload = await page.evaluate(async () => {
            const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
                await import('/src/modules/AudioRendering/useCases/index.ts');
            const transport: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return {
                retained: rendering.getAgentMeasurementArtifacts().length,
                playing: transport.transportStore.value?.isPlaying,
            };
        });
        expect(afterReload).toEqual({ retained: 0, playing: false });
        const agentTab = page.getByTestId('agent-tab-button');
        if ((await agentTab.count()) === 0) {
            await page.getByTestId('toggle-bottom-dock').click();
        }
        await agentTab.click({ timeout: 10_000 });
        const history = page.getByTestId('agent-workspace').getByRole('region', { name: 'Agent change history' });
        await expect(history).toBeVisible();
        const revert = history.getByRole('button', { name: /^Revert agent changes / });
        await expect(revert).toHaveCount(1);
        await expect(revert).toBeEnabled();
        await revert.click();
        await expect.poll(levels).toEqual([0, 0]);
        expect((await projectTruth(page)).pcm).toEqual(beforeAudition.pcm);
        expect(provider.failures).toEqual([]);
        expect(provider.requests).toHaveLength(4);
        expect(JSON.parse(provider.completionRequests[3] ?? 'null') as unknown).toMatchObject({
            tool_choice: 'required',
        });
        expect(egress).toEqual([]);
        expect(JSON.stringify(provider.requests)).not.toMatch(
            /channelData|baselineIntegratedLoudness|previewIntegratedLoudness/
        );
    } finally {
        try {
            await cleanupAfterFailure(() =>
                test.info().attach('configured-provider-wire', {
                    body: JSON.stringify({ failures: provider.failures, requests: provider.requests }),
                    contentType: 'application/json',
                })
            );
        } finally {
            await cleanupAfterFailure(() => provider.close());
        }
    }
});
