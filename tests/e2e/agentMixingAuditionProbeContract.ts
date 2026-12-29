export type ProbeBlock = {
    frame: number;
    selected: number[];
    upstream: number[];
    clock: { ordinal: number; raw: number; native: number | null; length: number };
};

export type SourceStart = {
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

export type Invocation = {
    start: SourceStart;
    buffer: AudioBuffer | null;
    before: number;
    after: number;
    capturedBlocks: number;
    immediate: boolean;
};

export type OnsetCrossing = { native: number | null; index: number; length: number; threshold: number };

export type AuditionFit = {
    residual: number;
    bestShift: number;
    audioFrame: number;
    startLagFrames: number;
    count: number;
    windowEndFrame: number;
    outputEnergy: number;
    upstreamEnergy: number;
};
export type ReferenceEvidence = {
    invocation: [number, number];
    search?: [number, number];
    matches?: number[];
    firstSound?: number;
    prefix?: [number, number];
    fitted?: number[];
    onset: OnsetCrossing | null;
};
export type AuditionReference =
    | { status: 'pending' }
    | { status: 'refused'; reason: string; evidence: ReferenceEvidence }
    | { status: 'dated'; result: AuditionFit; evidence: ReferenceEvidence };

export type OnsetHistory = { rows: number[]; count: number; threshold: number };

export type AuditionProbeRuntime = {
    blocks: ProbeBlock[];
    starts: SourceStart[];
    armedSide: SourceStart['side'] | null;
    invocation: Invocation | null;
    onsetCrossing: OnsetCrossing | null;
    onsetNode: AudioWorkletNode | null;
    onsetFrame: number | null;
    onsetHistory: ((history: OnsetHistory) => void) | null;
    onsetPhase: 'scheduled' | 'unavailable';
    tapPhase: 'scheduled' | 'unavailable';
    sideBuffer: (side: SourceStart['side']) => AudioBuffer;
    firstSoundingIndex: (side: SourceStart['side']) => number;
    armOnset: (side: SourceStart['side']) => Promise<void>;
    holdResume: () => Promise<void>;
    fitAuditionPcm: (
        fitted: ProbeBlock[],
        audioFrame: number,
        startFrame: number,
        expected: Float32Array,
        gain: number
    ) => AuditionFit;
    residual: () => AuditionReference;
    boundaryControls: (origin: number) => {
        upper: AuditionReference;
        earliest: AuditionReference;
        outside: AuditionReference;
    };
    failureReceipt: () => Promise<unknown>;
};

declare global {
    var __auditionStartLagFrames: number | undefined;
    var __sourdawAuditionProbeRuntime: AuditionProbeRuntime | undefined;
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
