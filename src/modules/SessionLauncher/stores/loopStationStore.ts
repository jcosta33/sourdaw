import { createStore } from '#/infra/store/createStore';

export const DEFAULT_OVERDUB_FEEDBACK = 100;

export type LoopSlotState =
    | 'empty'
    | 'waiting'
    | 'queuedRecord'
    | 'recording'
    | 'queuedFinish'
    | 'finishing'
    | 'ready'
    | 'playing'
    | 'overdubbing'
    | 'stopped';

export type LoopLayer = {
    id: string;
    /** Layer index (0 = base, 1+ = overdubs) */
    layerIndex: number;
    recordedAt: string;
    /** This layer has been mixed into the resident loop PCM. */
    mixedOverdub?: true;
    muted: boolean;
    /** Volume level (0-1) */
    volume: number;
};

export type LoopSlot = {
    id: string;
    trackId: string;
    row: number;
    column: number;
    state: LoopSlotState;
    /** Loop duration in beats (set after first recording) */
    lengthBeats: number;
    /** Quarter-note beats per bar at recording time; null when mixed meters crossed the pass, omitted for legacy loops. */
    recordedBeatsPerBar?: number | null;
    /** Resident cache identity for the committed loop. */
    audioBufferId?: string;
    overdubHistory?: 'undo' | 'redo' | 'pending';
    /** Runtime overdub feedback percentage (0-100); defaults to 100 when unset. */
    overdubFeedback?: number;
    layers: LoopLayer[];
    loopCount: number;
    volume: number;
    quantize: boolean;
    fadeBeats: number;
};

export type LoopStationState = {
    slots: LoopSlot[];
    sceneCount: number;
    activeScene: number;
    /** Global record arm */
    armed: boolean;
    syncToTransport: boolean;
    /** Musical quantum for manual first passes while synced and rolling. */
    recordQuantization?: 'bar' | 'off';
    /** Runtime first-pass length in physical bars (0 = manual Finish). */
    fixedLoopLengthBars: number;
};

export const loopStationStore = createStore<LoopStationState>({
    initialData: {
        slots: [],
        sceneCount: 8,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        recordQuantization: 'bar',
        fixedLoopLengthBars: 0,
    },
});
