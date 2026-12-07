import type { openCachedAudioBufferHold, playLoopStationBuffer } from '#/modules/AudioEngine/useCases';

export type LoopSlotCapture = {
    kind: 'capture';
    dispose: () => void;
    finish: () => void;
};

type LoopSlotPlayback = {
    kind: 'loop';
    bufferId: string;
    cacheHold: ReturnType<typeof openCachedAudioBufferHold>;
    playing: ReturnType<typeof playLoopStationBuffer> | null;
};

export const loopSlotAudio = new Map<string, LoopSlotCapture | LoopSlotPlayback>();
