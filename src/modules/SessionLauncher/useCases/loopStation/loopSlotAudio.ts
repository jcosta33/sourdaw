import type { LoopLayer } from '../../stores/loopStationStore';

import type { openCachedAudioBufferHold, playLoopStationBuffer } from '#/modules/AudioEngine/useCases';

export type LoopSlotCapture = {
    kind: 'capture';
    dispose: () => void;
    finish: () => void;
};

type LoopSlotOverdub = {
    dispose: () => void;
    finish: () => void;
};

export type LoopSlotPlayback = {
    kind: 'loop';
    bufferId: string;
    cacheHold: ReturnType<typeof openCachedAudioBufferHold>;
    playing: ReturnType<typeof playLoopStationBuffer> | null;
    overdub?: LoopSlotOverdub;
    history?: {
        bufferId: string;
        cacheHold: ReturnType<typeof openCachedAudioBufferHold>;
        layers: LoopLayer[];
        direction: 'undo' | 'redo';
        root: ReturnType<typeof import('#/modules/CrdtDocument/useCases').captureProjectRootIdentity>;
    };
};

export const loopSlotAudio = new Map<string, LoopSlotCapture | LoopSlotPlayback>();
