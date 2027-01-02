import { type MemorySnapshot } from './metrics';
import { type ScaleAudioAssetKey, type ScaleProjectPlan } from './projectPlan';

export type BuildScaleProjectOptions = {
    trackCount: number;
    seed?: number;
    durationBeats?: number;
};

export type BuiltScaleProject = {
    plan: ScaleProjectPlan;
    projectId: string;
    sdawBytes: Uint8Array;
    audioFiles: Readonly<Record<ScaleAudioAssetKey, Uint8Array>>;
    loadTimeMs: number;
    memory: MemorySnapshot;
};

export type WrittenScaleProjectBundle = {
    sdawPath: string;
    planPath: string;
    audioDir: string;
};

export type ScaleBuilderModule = {
    buildScaleProject: (options: BuildScaleProjectOptions) => Promise<BuiltScaleProject>;
    writeScaleProjectBundle: (outDir: string, built: BuiltScaleProject) => WrittenScaleProjectBundle;
};
