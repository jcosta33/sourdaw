import { type getEngineState } from './getEngineState';
import { type readNativeEngineStatus } from './readNativeEngineStatus';
import { type readNativeOutputLatency } from './readNativeOutputLatency';

export type DescribeOutputLatencyInput = {
    native: ReturnType<typeof readNativeOutputLatency>;
    nativeStatus: ReturnType<typeof readNativeEngineStatus>;
    engineInfo: ReturnType<typeof getEngineState>;
};

type OutputLatencyDescription = {
    /** Milliseconds, or `null` when the audible engine has published no figure. */
    outputLatencyMs: number | null;
    title: string;
};

/**
 * The output-latency tooltip's fixed shape: a total, split into the buffer
 * term (labeled per carrier — the native engine's own buffer, or Web Audio's
 * context) and the device term, with the standing caveat that this path
 * excludes plug-in delay compensation.
 */
function outputLatencyTitle(bufferLabel: string, bufferMs: number, deviceMs: number): string {
    const totalMs = bufferMs + deviceMs;
    return (
        `Output latency ${totalMs.toFixed(1)} ms` +
        ` = ${bufferLabel} ${bufferMs.toFixed(1)} ms` +
        ` + device ${deviceMs.toFixed(1)} ms.` +
        ' Hardware output path only — excludes plug-in delay compensation.'
    );
}

/**
 * The output-latency readout and its tooltip breakdown.
 *
 * The readout follows the audible carrier. When Web Audio carries the
 * monitor, its `baseLatency + outputLatency` sum is the delay the listener
 * hears, so it is the readout. When the native session carries the monitor,
 * Web Audio's context figures describe a path nobody is on: they are real
 * numbers about the wrong engine, and showing them while the native figure
 * has not landed would substitute a healthy context's latency for the
 * native engine's absent one — so there is no figure instead.
 */
export function describeOutputLatency({
    native,
    nativeStatus,
    engineInfo,
}: DescribeOutputLatencyInput): OutputLatencyDescription {
    if (nativeStatus.audibleCarrier) {
        if (native) {
            const contextMs = native.contextSeconds * 1000;
            const deviceMs = native.deviceSeconds * 1000;
            return {
                outputLatencyMs: contextMs + deviceMs,
                title: outputLatencyTitle('native engine buffer', contextMs, deviceMs),
            };
        }
        return {
            outputLatencyMs: null,
            title:
                'Native engine is the audible output; its output latency has not been published.' +
                ' Web Audio figures would describe a path nobody hears.',
        };
    }
    const baseLatencyMs = engineInfo.baseLatency * 1000;
    const deviceLatencyMs = engineInfo.outputLatency * 1000;
    return {
        outputLatencyMs: baseLatencyMs + deviceLatencyMs,
        title: outputLatencyTitle('context', baseLatencyMs, deviceLatencyMs),
    };
}
