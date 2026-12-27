export type SoundedLoopSeam = {
    generation: number;
    passIndex: number;
    loopStart: number;
    loopEnd: number;
};

export const soundedLoopSeamRef: { current: SoundedLoopSeam | null } = {
    current: null,
};
