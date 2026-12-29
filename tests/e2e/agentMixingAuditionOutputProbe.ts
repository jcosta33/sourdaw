import { type Page } from '@playwright/test';

import type {
    AuditionProbeRuntime,
    OnsetCrossing,
    OnsetHistory,
    ProbeBlock,
    SourceStart,
} from './agentMixingAuditionProbeContract';

export async function installAuditionOutputProbe(
    page: Page,
    input: { id: string; processorSource: string }
): Promise<void> {
    await page.evaluate(async ({ id, processorSource }) => {
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const engineRepository: typeof import('../../src/modules/AudioEngine/repositories/createWebAudioEngine') =
            await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
        const container: typeof import('../../src/infra/di/Container') = await import('/src/infra/di/Container.ts');
        const aiRuntime: typeof import('../../src/modules/AiRuntime/stores') =
            await import('/src/modules/AiRuntime/stores/index.ts');
        const rendering: typeof import('../../src/modules/AudioRendering/useCases') =
            await import('/src/modules/AudioRendering/useCases/index.ts');
        const confirmation = aiRuntime.pendingActionConfirmationStore.value?.confirmations.find(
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
        const notInstalled = (): never => {
            throw new Error('The measured audition probe phase is not installed.');
        };
        const runtime: AuditionProbeRuntime = {
            blocks,
            starts,
            armedSide: null,
            invocation: null,
            onsetCrossing: null,
            onsetNode: null,
            onsetFrame: null,
            onsetHistory: null,
            onsetPhase: 'unavailable',
            tapPhase: 'unavailable',
            sideBuffer: notInstalled,
            firstSoundingIndex: notInstalled,
            armOnset: notInstalled,
            holdResume: notInstalled,
            fitAuditionPcm: notInstalled,
            residual: notInstalled,
            boundaryControls: notInstalled,
            failureReceipt: notInstalled,
        };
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
        runtime.tapPhase = schedulePhase(tap, tapPhaseStart);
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
        const disconnectOnset = () => {
            runtime.onsetNode?.disconnect();
            runtime.onsetNode = null;
            runtime.onsetFrame = null;
            runtime.onsetCrossing = null;
            runtime.armedSide = null;
        };
        const sideBuffer = (side: 'baseline' | 'preview') => (side === 'baseline' ? baseline : proposal).buffer;
        const firstSoundingIndex = (side: 'baseline' | 'preview') =>
            sideBuffer(side)
                .getChannelData(0)
                .findIndex((sample) => sample !== 0);
        const armOnset = async (side: 'baseline' | 'preview') => {
            disconnectOnset();
            runtime.armedSide = side;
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
            runtime.onsetPhase = schedulePhase(node, phaseStart);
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
                    runtime.onsetHistory?.({
                        rows: event.data.rows,
                        count: event.data.count,
                        threshold: event.data.threshold,
                    });
                }
                if (event.data.ready === true) {
                    ready.resolve();
                    return;
                }
                if (node === runtime.onsetNode && event.data.onsetFrame !== undefined) {
                    runtime.onsetFrame = event.data.onsetFrame;
                    runtime.onsetCrossing = event.data.onsetCrossing ?? null;
                }
            };
            node.connect(silentPull);
            runtime.onsetNode = node;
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
                const source = Reflect.apply(factory, receiver, args) as AudioBufferSourceNode;
                let gain = 1;
                source.connect = new Proxy(source.connect, {
                    apply(connect, node, connectArgs) {
                        if (connectArgs[0] instanceof GainNode) {
                            gain = connectArgs[0].gain.value;
                        }
                        return Reflect.apply(connect, node, connectArgs) as AudioNode | void;
                    },
                });
                source.start = new Proxy(source.start, {
                    apply(start, node, args) {
                        const startArgs = args as Parameters<AudioBufferSourceNode['start']>;
                        let side: 'baseline' | 'preview' | null = null;
                        if (source.buffer === baseline.buffer) {
                            side = 'baseline';
                        } else if (source.buffer === proposal.buffer) {
                            side = 'preview';
                        }
                        if (side === null) {
                            Reflect.apply(start, node, startArgs);
                            return undefined;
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
                        const onsetNode = runtime.onsetNode;
                        if (onsetNode !== null) {
                            source.connect(onsetNode);
                        }
                        stallMainThread(now);
                        const before = Math.round(context.currentTime * context.sampleRate);
                        Reflect.apply(start, node, startArgs);
                        const after = Math.round(context.currentTime * context.sampleRate);
                        startRecord.accepted = true;
                        const [when, offset] = startArgs;
                        runtime.invocation = {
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
                        return undefined;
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
                    Reflect.apply(disconnect, receiver, args);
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
                    const resumed = Reflect.apply(resume, receiver, args) as Promise<void>;
                    return Promise.all([resumed, held.promise]).then(() => undefined);
                },
            });
        };
        runtime.sideBuffer = sideBuffer;
        runtime.firstSoundingIndex = firstSoundingIndex;
        runtime.armOnset = armOnset;
        runtime.holdResume = holdResume;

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
                runtime.invocation = null;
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
            failureReceipt: () => runtime.failureReceipt(),
            residual: () => runtime.residual(),
            boundaryControls: (origin) => runtime.boundaryControls(origin),
        };
        window.__sourdawAuditionProbeRuntime = runtime;
    }, input);
}
