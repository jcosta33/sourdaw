import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';

import { analyzeNativePitch } from '../../repositories/audioAnalysis/analyze-native-pitch';
import { listenPitchAnalysisProgress } from '../../repositories/audioAnalysis/listen-pitch-analysis-progress';
import { audioBufferCache } from '../../stores/audioBufferCache';

// The generated WASM glue is a realm singleton: the worklet realm initializes
// its own copy, so the main thread must initialize before reading any analysis
// export — an uninitialized glue throws, and the editor would hang on the
// "Analyzing…" spinner when the throw skips resetting `isAnalyzing`. The
// default export is the standard wasm-bindgen async init; load the module only
// at call time so the AudioEngine use-case entry point (and Project's use-case
// recovery) can evaluate after a failed WASM graph.
type DawDspPitchModule = typeof import('#/modules/AudioEngine/wasm/daw_dsp.js');
let mainThreadPitchWasmPromise: Promise<DawDspPitchModule> | null = null;
function loadDawDspPitchModule(): Promise<DawDspPitchModule> {
    if (!mainThreadPitchWasmPromise) {
        mainThreadPitchWasmPromise = import('#/modules/AudioEngine/wasm/daw_dsp.js').then(async (mod) => {
            await mod.default();
            return mod;
        });
    }
    return mainThreadPitchWasmPromise;
}

export type PitchPoint = {
    time_ms: number;
    frequency_hz: number;
    confidence: number;
    voiced: boolean;
};

export type PitchContour = {
    points: PitchPoint[];
    sample_rate: number;
    hop_size: number;
    algorithm?: string;
};

export type PitchSegment = {
    start_time_ms: number;
    end_time_ms: number;
    shift_semitones: number;
};

type AnalyzePitchForClipOutput =
    { status: 'analyzed'; contour: PitchContour } | { status: 'no-buffer'; reason: 'missing-clip-or-buffer' };

type AnalyzePitchForClipInput = {
    clipId: string;
    onStart: () => void;
    onProgress: (progress: number) => void;
};

type AnalyzePitchWithWasmInput = {
    targetClip: PitchAnalysisClip;
    onProgress: (progress: number) => void;
};

type PitchAnalysisClip = {
    id: string;
    type: 'audio';
    fileId?: string;
    audioBufferId?: string;
};

function findAudioClip(clipId: string): PitchAnalysisClip | null {
    const tracks = trackStore.value?.tracks ?? [];
    for (const track of tracks) {
        for (const clip of track.clips) {
            const candidate: {
                id: string;
                type: 'audio' | 'midi';
                fileId?: string;
                audioBufferId?: string;
            } = clip;
            if (candidate.id === clipId && candidate.type === 'audio') {
                return {
                    id: candidate.id,
                    type: 'audio',
                    fileId: candidate.fileId,
                    audioBufferId: candidate.audioBufferId,
                };
            }
        }
    }
    return null;
}

function getCachedAudioBuffer(clip: PitchAnalysisClip): AudioBuffer | null {
    if (!clip.audioBufferId) {
        return null;
    }
    return audioBufferCache.get(clip.audioBufferId) ?? null;
}

async function analyzePitchWithWasm({ targetClip, onProgress }: AnalyzePitchWithWasmInput): Promise<PitchContour> {
    const buffer = getCachedAudioBuffer(targetClip);
    if (!buffer) {
        throw new Error('Could not get audio buffer for clip');
    }

    // The wasm-bindgen glue must be initialized on the main thread before any
    // `daw_dsp` export is read.
    const { analyze_pitch_wasm } = await loadDawDspPitchModule();

    // Artificial progress steps to keep UI somewhat responsive.
    const progressSteps = [0.2, 0.5, 0.8];
    for (const step of progressSteps) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        onProgress(step);
    }

    const channelData = buffer.getChannelData(0);
    const jsonStr = analyze_pitch_wasm(channelData, buffer.sampleRate);
    return JSON.parse(jsonStr) as PitchContour;
}

/**
 * Runs the offline native pitch analysis on a full audio clip via native IPC or WASM fallback.
 */
export async function analyzePitchForClip({
    clipId,
    onStart,
    onProgress,
}: AnalyzePitchForClipInput): Promise<AnalyzePitchForClipOutput> {
    const targetClip = findAudioClip(clipId);

    if (!targetClip || !targetClip.audioBufferId) {
        logger.info(`[analyzePitchForClip] no buffer resolved for clipId=${clipId}`);
        return { status: 'no-buffer', reason: 'missing-clip-or-buffer' };
    }

    const analysisId = crypto.randomUUID();
    let unlisten: (() => void) | null = null;

    try {
        onStart();
        unlisten = await listenPitchAnalysisProgress({
            analysisId,
            onProgress,
        });

        let contour: PitchContour | null = null;
        // The native analyzer reads a file; audio that was never one is analyzed from its cached buffer.
        if (unlisten && targetClip.fileId) {
            contour = await analyzeNativePitch({
                analysisId,
                audioPath: targetClip.fileId,
            });
        }

        if (!contour) {
            contour = await analyzePitchWithWasm({ targetClip, onProgress });
        }

        return { status: 'analyzed', contour };
    } catch (error) {
        console.error('Pitch analysis failed:', error);
        throw error;
    } finally {
        if (unlisten) {
            unlisten();
        }
    }
}
