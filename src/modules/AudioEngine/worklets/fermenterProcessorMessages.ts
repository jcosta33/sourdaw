/**
 * Fermenter worklet wire protocol: message shapes, parameter translation and
 * compiled parameter-automation schedules.
 */

import type {
    AdmitFermenterOfflineNotes,
    FermenterNoteMessage,
    FermenterOfflineNote,
} from '../models/FermenterOfflineNotes';

export type ParamAutomationSegment = {
    startFrame: number;
    endFrame: number;
    startValue: number;
    endValue: number;
};

export type ParamAutomationSchedule = {
    paramId: number;
    segments: ParamAutomationSegment[];
    segmentIndex: number;
    lastValue: number | undefined;
};

export type FermenterParamAutomationMsg = {
    type: 'paramAutomation';
    paramId: number;
    segments: ParamAutomationSegment[];
};

export type FermenterControlMsg =
    | FermenterNoteMessage
    | { type: 'allNotesOff' }
    | { type: 'param'; name: string; value: number }
    | FermenterParamAutomationMsg
    | { type: 'patch'; patch: Record<string, number | number[]> };

export type FermenterMsg =
    | AdmitFermenterOfflineNotes
    | { type: 'init' }
    | { type: 'init-sab'; sab: SharedArrayBuffer; byteOffset: number }
    | { type: 'dispose' }
    | FermenterControlMsg;

export type FermenterQueued = FermenterOfflineNote & { queueSequence: number };
export type FermenterSchedulingMode = 'live' | 'offline';

export function camelToSnake(str: string): string {
    const snake = str.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (snake === 'filter_cutoff') {
        return 'cutoff';
    }
    if (snake === 'filter_resonance') {
        return 'resonance';
    }
    if (snake === 'filter_env_amount') {
        return 'mod_env_to_filter';
    }
    if (snake === 'lfo_pitch_amount') {
        return 'mod_lfo_to_pitch';
    }
    if (snake === 'osc_engine') {
        return 'engine';
    }
    if (snake === 'osc_drift') {
        return 'drift';
    }
    if (snake === 'portamento_time') {
        return 'portamento';
    }
    return snake;
}
