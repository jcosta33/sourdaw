import {
    CLIP_GAIN_LAW,
    CLIP_MAX_GAIN,
    FADER_MAX_GAIN,
    METRONOME_LEVEL_LAW,
    SEND_LEVEL_LAW,
    TRACK_FADER_LAW,
    type LevelLaw,
} from '#/utils/audioLevelLaw';

import { type RuntimeActionType } from '../models/RuntimeAction';

export type LevelPayloadFields = {
    linearKey: string;
    /** The widest linear amplitude the control stores; the decibel ceiling of `law` is this same bound. */
    linearMax: number;
    absoluteKey: string;
    law: LevelLaw;
};

/**
 * The level fields of every action whose payload is range-checked against a level law. The validator
 * and the refusal reader both read this table, so the bound a payload is judged by and the bound it is
 * reported against cannot differ.
 */
export const LEVEL_PAYLOAD_FIELDS = {
    setTrackGain: { linearKey: 'gain', linearMax: FADER_MAX_GAIN, absoluteKey: 'gainDb', law: TRACK_FADER_LAW },
    setMasterGain: { linearKey: 'gain', linearMax: FADER_MAX_GAIN, absoluteKey: 'gainDb', law: TRACK_FADER_LAW },
    setClipGain: { linearKey: 'gain', linearMax: CLIP_MAX_GAIN, absoluteKey: 'gainDb', law: CLIP_GAIN_LAW },
    setMetronomeVolume: {
        linearKey: 'volume',
        linearMax: 1,
        absoluteKey: 'volumeDb',
        law: METRONOME_LEVEL_LAW,
    },
    setSend: { linearKey: 'level', linearMax: 1, absoluteKey: 'levelDb', law: SEND_LEVEL_LAW },
    addSend: { linearKey: 'level', linearMax: 1, absoluteKey: 'levelDb', law: SEND_LEVEL_LAW },
} as const satisfies Partial<Record<RuntimeActionType, LevelPayloadFields>>;

export type LevelPayloadActionType = keyof typeof LEVEL_PAYLOAD_FIELDS;

/**
 * The widest relative level change a single command may ask for.
 *
 * A fader's whole useful travel is 60 dB, so a larger step is never an edit
 * anybody meant: it is a misplaced decimal point, and one that would otherwise
 * be reported only as "out of range" after the arithmetic ran.
 */
export const MAX_LEVEL_DELTA_DB = 60;

/**
 * A level is stated once. Two forms in one payload are a contradiction rather
 * than a preference, and none at all leaves nothing to write.
 */
export function statesLevelOnce(param: Record<string, unknown>, linearKey: string, absoluteKey: string): boolean {
    return [linearKey, absoluteKey, 'deltaDb'].filter((key) => Object.hasOwn(param, key)).length === 1;
}
