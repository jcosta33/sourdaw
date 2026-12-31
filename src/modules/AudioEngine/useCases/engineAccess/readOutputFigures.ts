import { describeOutputLatency, type DescribeOutputLatencyInput } from './describeOutputLatency';
import { getEngineDiagnostics } from './getEngineDiagnostics';
import { getEngineState } from './getEngineState';
import { readNativeEngineStatus } from './readNativeEngineStatus';
import { readNativeOutputLatency } from './readNativeOutputLatency';

/** What the audible engine reports about its output. A figure it does not report is `null`. */
export type OutputFigures = {
    outputLatencyMs: number | null;
    bufferMs: number | null;
    bufferSamples: number | null;
    deviceMs: number | null;
    sampleRateHz: number | null;
    latencyProfile: ReturnType<typeof getEngineDiagnostics>['context']['latencyProfile'];
};

type OutputFiguresInput = DescribeOutputLatencyInput & Pick<OutputFigures, 'latencyProfile'>;

/** An engine reads zero for a term it has nothing to say about, so zero is not a figure. */
const reported = (value: number): number | null => (value > 0 ? value : null);

function describeNativeFigures({ native, nativeStatus, engineInfo, latencyProfile }: OutputFiguresInput): OutputFigures {
    const { outputLatencyMs } = describeOutputLatency({ native, nativeStatus, engineInfo });
    const figures: OutputFigures = {
        outputLatencyMs,
        bufferMs: null,
        bufferSamples: null,
        deviceMs: null,
        sampleRateHz: null,
        latencyProfile,
    };
    const { diagnostics } = nativeStatus;
    if (!diagnostics) {
        return figures;
    }
    figures.sampleRateHz = reported(diagnostics.sampleRate);
    if (native) {
        figures.deviceMs = reported(native.deviceSeconds * 1000);
    }
    // Some backends report their buffer and no output path, so the buffer stands without a total.
    if (diagnostics.running && diagnostics.sampleRate > 0 && diagnostics.outputBufferFrames > 0) {
        figures.bufferSamples = diagnostics.outputBufferFrames;
        figures.bufferMs = (diagnostics.outputBufferFrames / diagnostics.sampleRate) * 1000;
    }
    return figures;
}

function describeWebAudioFigures(input: OutputFiguresInput): OutputFigures {
    const { engineInfo, latencyProfile } = input;
    // A closed or missing context answers with placeholders, the sample rate among them.
    if (engineInfo.state === 'closed') {
        return {
            outputLatencyMs: null,
            bufferMs: null,
            bufferSamples: null,
            deviceMs: null,
            sampleRateHz: null,
            latencyProfile: null,
        };
    }
    const { outputLatencyMs } = describeOutputLatency(input);
    return {
        outputLatencyMs: reported(outputLatencyMs ?? 0),
        bufferMs: reported(engineInfo.baseLatency * 1000),
        // Web Audio reports no buffer size in samples.
        bufferSamples: null,
        deviceMs: reported(engineInfo.outputLatency * 1000),
        sampleRateHz: reported(engineInfo.sampleRate),
        latencyProfile,
    };
}

export function describeOutputFigures(input: OutputFiguresInput): OutputFigures {
    if (input.nativeStatus.audibleCarrier) {
        return describeNativeFigures(input);
    }
    return describeWebAudioFigures(input);
}

/** The audible engine's figures as they stand now. */
export function readOutputFigures(): OutputFigures {
    return describeOutputFigures({
        native: readNativeOutputLatency(),
        nativeStatus: readNativeEngineStatus(),
        engineInfo: getEngineState(),
        latencyProfile: getEngineDiagnostics().context.latencyProfile,
    });
}
