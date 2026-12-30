type MasterStereoTap = Readonly<{
    left: AnalyserNode;
    right: AnalyserNode;
}>;

/** About 43 ms at 48 kHz, longer than a display frame, so no hit falls between two meter reads. */
const TAP_FFT_SIZE = 2048;

const taps = new WeakMap<AudioNode, MasterStereoTap>();

function createChannelAnalyser(context: BaseAudioContext): AnalyserNode {
    const analyser = context.createAnalyser();
    analyser.fftSize = TAP_FFT_SIZE;
    return analyser;
}

function createMasterStereoTap(context: BaseAudioContext, source: AudioNode): MasterStereoTap {
    // Two channels whatever the source carries, so a mono input reads on both sides.
    const input = context.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers';

    const splitter = context.createChannelSplitter(2);
    const left = createChannelAnalyser(context);
    const right = createChannelAnalyser(context);

    // Silent, and there only because Web Audio processes what reaches the destination.
    const sink = context.createGain();
    sink.gain.value = 0;

    source.connect(input);
    input.connect(splitter);
    splitter.connect(left, 0);
    splitter.connect(right, 1);
    left.connect(sink);
    right.connect(sink);
    sink.connect(context.destination);

    return { left, right };
}

/** The display-only left and right analysers of `source`, built on the first call and reused after it. */
export function getMasterStereoTap(context: BaseAudioContext, source: AudioNode): MasterStereoTap {
    let tap = taps.get(source);
    if (!tap) {
        tap = createMasterStereoTap(context, source);
        taps.set(source, tap);
    }
    return tap;
}
