import { captureMemorySnapshot, type MemorySnapshot } from '../project-scale/metrics';
import {
    type NativeBenchOptions,
    type NativeScaleBenchResult,
    runNativeScaleBench,
} from '../project-scale/nativeRunner';
import { DEFAULT_SCALE_SEED } from '../project-scale/projectPlan';

import { type SoakCycleOptions, type SoakCycleResult, type SoakSessionAdapter } from './runner';

export type NativeSoakSessionOptions = {
    webSession: SoakSessionAdapter;
    trackCount?: number;
    seed?: number;
    bufferSizes?: readonly number[];
    nativeBenchDurationSeconds?: number;
    sampleRate?: number;
    runNativeBench?: (options: NativeBenchOptions) => NativeScaleBenchResult;
};

const DEFAULT_NATIVE_TRACK_COUNT = 30;
const DEFAULT_NATIVE_BUFFER_SIZES = [128, 256] as const;
const DEFAULT_NATIVE_BENCH_SECONDS = 2;
const DEFAULT_SAMPLE_RATE = 48_000;

export function createNativeSoakSession(options: NativeSoakSessionOptions): SoakSessionAdapter {
    const trackCount = options.trackCount ?? DEFAULT_NATIVE_TRACK_COUNT;
    const baseSeed = options.seed ?? DEFAULT_SCALE_SEED;
    const bufferSizes = options.bufferSizes ?? DEFAULT_NATIVE_BUFFER_SIZES;
    const durationSeconds = options.nativeBenchDurationSeconds ?? DEFAULT_NATIVE_BENCH_SECONDS;
    const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const runNativeBench = options.runNativeBench ?? runNativeScaleBench;

    return {
        engine: 'native',
        async runCycle(cycleOptions: SoakCycleOptions): Promise<SoakCycleResult> {
            const webResult = await options.webSession.runCycle(cycleOptions);
            const nativeResult = runNativeBench({
                trackCount,
                seed: baseSeed + cycleOptions.cycleIndex,
                bufferSizes,
                durationSeconds,
                sampleRate,
            });
            let dropouts = 0;
            for (const metric of nativeResult.bufferSizes) {
                dropouts += metric.dropoutCount;
            }
            return {
                dropouts,
                clockAudioDriftMs: webResult.clockAudioDriftMs,
                undoDurationMs: webResult.undoDurationMs,
                saveDurationMs: webResult.saveDurationMs,
                memory: captureMemorySnapshot(),
            };
        },
        resetNewProject(): Promise<MemorySnapshot> {
            return options.webSession.resetNewProject();
        },
        dispose(): Promise<void> {
            return options.webSession.dispose();
        },
    };
}
