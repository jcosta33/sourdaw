/**
 * Loop station store — manages live looping state.
 *
 * Extracted from loopStationUseCases.ts — stores should live in stores/,
 * not inside use case files.
 */

import { createStore } from '#/infra/store/createStore';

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
    /** When this layer was recorded */
    recordedAt: string;
    /** This layer has been mixed into the resident loop PCM. */
    mixedOverdub?: true;
    /** Whether this layer is muted */
    muted: boolean;
    /** Volume level (0-1) */
    volume: number;
};

export type LoopSlot = {
    id: string;
    /** Which track this slot is on */
    trackId: string;
    /** Row index in the clip launcher grid */
    row: number;
    /** Column index */
    column: number;
    /** Current state */
    state: LoopSlotState;
    /** Loop duration in beats (set after first recording) */
    lengthBeats: number;
    /** Resident cache identity for the committed loop. */
    audioBufferId?: string;
    overdubHistory?: 'undo' | 'redo' | 'pending';
    /** Overdub layers */
    layers: LoopLayer[];
    /** Number of times the loop has repeated */
    loopCount: number;
    /** Master volume */
    volume: number;
    /** Is quantize-to-bar enabled? */
    quantize: boolean;
    /** Fade-in/out duration in beats */
    fadeBeats: number;
};

export type LoopStationState = {
    slots: LoopSlot[];
    /** How many columns (scenes) */
    sceneCount: number;
    /** Active scene column index */
    activeScene: number;
    /** Global record arm */
    armed: boolean;
    /** Sync to transport tempo */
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
