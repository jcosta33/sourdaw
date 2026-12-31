import { logger } from '#/infra/logger/appLogger';
import { hasSharedArrayBuffer } from '#/utils/capabilities';

import { createNativeMasterPcmRing, type NativeMasterPcmRing } from '../engineTransport/createNativeMasterPcmRing';

import { createSpectrumAnalyser } from './createSpectrumAnalyser';

type MasterDisplayEngine = Readonly<{
    context: BaseAudioContext;
    masterAnalyser: AudioNode;
    isAudioAvailable: () => boolean;
}>;

export type MasterDisplayAnalysers = Readonly<{
    context: BaseAudioContext;
    /** The whole mix as the analysers get it: Web Audio's own strips and the native PCM together. */
    analysisBus: AudioNode;
    mono: AnalyserNode;
    spectrum: AnalyserNode;
    left: AnalyserNode;
    right: AnalyserNode;
    ring: NativeMasterPcmRing;
    dispose: () => void;
}>;

const MASTER_ANALYSER_FFT_SIZE = 256;
const MASTER_ANALYSER_SMOOTHING = 0.8;

function createTimeDomainAnalyser(context: BaseAudioContext): AnalyserNode {
    const analyser = context.createAnalyser();
    analyser.fftSize = MASTER_ANALYSER_FFT_SIZE;
    analyser.smoothingTimeConstant = MASTER_ANALYSER_SMOOTHING;
    return analyser;
}

function disconnectNodes(nodes: ReadonlyArray<AudioNode>): void {
    for (const node of nodes) {
        node.disconnect();
    }
}

function createFeedNode(context: BaseAudioContext): AudioWorkletNode | null {
    try {
        return new AudioWorkletNode(context, 'native-master-feed-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
        });
    } catch (error) {
        logger.warn('[AudioEngine] native master feed worklet unavailable, using Web Audio master analysers', error);

        return null;
    }
}

function initFeedRing(feedNode: AudioWorkletNode): NativeMasterPcmRing | null {
    try {
        const ring = createNativeMasterPcmRing();

        feedNode.port.postMessage({ type: 'init', sab: ring.sab });

        return ring;
    } catch (error) {
        feedNode.port.close();
        logger.warn('[AudioEngine] native master feed worklet init failed, using Web Audio master analysers', error);

        return null;
    }
}

/**
 * Build the inaudible whole-mix analysis bus used while native carries programme
 * (#9690): the Web Audio master analyser (non-native strips, post-fader) and the
 * native PCM feed worklet sum into `analysisBus`, which fans out to dedicated
 * real `AnalyserNode`s pulled only by a gain-0 sink to `context.destination`.
 *
 * Nothing here connects to `masterGainNode`, `previewProgrammeGate`, or the
 * control-room listening path, so native PCM can never double-sound through Web
 * Audio speakers. Disconnecting `engine.masterAnalyser` uses the targeted
 * `disconnect(analysisBus)` overload so the engine's own listening and stereo
 * taps stay intact.
 *
 * Returns `null` when Web Audio, SAB, or the feed worklet is unavailable; callers
 * then keep serving the engine's original Web Audio master analysers.
 */
export function createMasterDisplayAnalysers(engine: MasterDisplayEngine): MasterDisplayAnalysers | null {
    if (!engine.isAudioAvailable() || !hasSharedArrayBuffer()) {
        return null;
    }
    if (typeof AudioWorkletNode === 'undefined') {
        return null;
    }

    const context = engine.context;
    const feedNode = createFeedNode(context);

    if (feedNode === null) {
        return null;
    }

    const ring = initFeedRing(feedNode);

    if (ring === null) {
        return null;
    }

    const analysisBus = context.createGain();
    analysisBus.gain.value = 1;
    analysisBus.channelCount = 2;
    analysisBus.channelCountMode = 'explicit';

    const mono = createTimeDomainAnalyser(context);
    const spectrum = createSpectrumAnalyser(context);
    const stereoSplitter = context.createChannelSplitter(2);
    const left = createTimeDomainAnalyser(context);
    const right = createTimeDomainAnalyser(context);
    const displaySink = context.createGain();
    displaySink.gain.value = 0;

    engine.masterAnalyser.connect(analysisBus);
    feedNode.connect(analysisBus);
    analysisBus.connect(mono);
    analysisBus.connect(spectrum);
    analysisBus.connect(stereoSplitter);
    stereoSplitter.connect(left, 0);
    stereoSplitter.connect(right, 1);
    mono.connect(displaySink);
    spectrum.connect(displaySink);
    left.connect(displaySink);
    right.connect(displaySink);
    displaySink.connect(context.destination);

    return {
        context,
        analysisBus,
        mono,
        spectrum,
        left,
        right,
        ring,
        dispose(): void {
            engine.masterAnalyser.disconnect(analysisBus);
            disconnectNodes([feedNode, analysisBus, mono, spectrum, stereoSplitter, left, right, displaySink]);
            feedNode.port.close();
        },
    };
}
