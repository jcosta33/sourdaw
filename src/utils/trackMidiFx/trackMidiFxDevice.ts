/** What the transforms read of a note; a note's other fields ride along untouched. */
export type TrackMidiFxNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    expression?: unknown;
};

/** The project's per-note probability roll, handed in because this layer cannot import the MIDI module. */
export type TrackMidiFxProbabilitySelector = (input: {
    projectProbabilitySeed: number;
    clipId: string;
    eventId: string;
    absoluteOccurrenceIndex: number;
    probabilityPercent: number;
}) => boolean;

/** Notes starting closer than this are one chord; the value of the MIDI module's same-beat tolerance. */
export const CHORD_START_TOLERANCE_BEATS = 1e-9;

/** The slice of a track's MIDI FX slot the note transforms read. */
export type TrackMidiFxDevice = {
    id: string;
    type: 'arp' | 'velocity' | 'probability';
    bypassed: boolean;
    parameterValues: Readonly<Record<string, number>>;
};

/**
 * Where one pass of a clip sits, so a roll made on it is the same one live
 * playback, an export and a freeze make: the project's probability seed, the
 * clip the notes belong to, and the pass counted on the clip's own grid.
 */
export type TrackMidiFxPass = {
    projectProbabilitySeed: number;
    clipId: string;
    absoluteOccurrenceIndex: number;
};

/** The parameter ids the Inspector writes for each kind, with their ranges and the value an unset one reads. */
export const TRACK_MIDI_FX_PARAMETERS = {
    arp: {
        rate: { min: 0.125, max: 1, fallback: 0.25 },
        mode: { min: 0, max: 3, fallback: 0 },
    },
    velocity: {
        scale: { min: 0.1, max: 2, fallback: 1 },
        offset: { min: -64, max: 64, fallback: 0 },
    },
    probability: {
        seed: { min: 1, max: 65_535, fallback: 12_345 },
        chance: { min: 0, max: 100, fallback: 100 },
    },
} as const;

type ParameterRange = { min: number; max: number; fallback: number };

function readParameterRange(deviceType: TrackMidiFxDevice['type'], parameterId: string): ParameterRange | undefined {
    const definitions: Readonly<Record<string, ParameterRange>> = TRACK_MIDI_FX_PARAMETERS[deviceType];
    if (!Object.hasOwn(definitions, parameterId)) {
        return undefined;
    }
    return definitions[parameterId];
}

/** A stored parameter clamped into its range; an unset or non-finite one reads the fallback. */
export function readTrackMidiFxParameter(
    device: TrackMidiFxDevice,
    parameterId: string,
    range: ParameterRange
): number {
    const stored = device.parameterValues[parameterId];
    if (stored === undefined || !Number.isFinite(stored)) {
        return range.fallback;
    }
    return Math.min(range.max, Math.max(range.min, stored));
}

/** What a MIDI FX editor shows: any live gesture draft, falling back to the clamped committed value. */
export function readMidiFxDisplayValue(
    device: TrackMidiFxDevice,
    parameterId: string,
    range: ParameterRange,
    draftValues: Readonly<Record<string, number>>
): number {
    const key = `${device.id}:${parameterId}`;
    const draft = draftValues[key];
    if (Object.hasOwn(draftValues, key) && draft !== undefined) {
        return draft;
    }
    return readTrackMidiFxParameter(device, parameterId, range);
}

/** The committed parameter value to restore to the audio engine when a transient preview is cancelled or refused. */
export function readTrackMidiFxCommittedValue(device: TrackMidiFxDevice, parameterId: string): number | undefined {
    const range = readParameterRange(device.type, parameterId);
    if (range) {
        return readTrackMidiFxParameter(device, parameterId, range);
    }
    const stored = device.parameterValues[parameterId];
    if (stored !== undefined && Number.isFinite(stored)) {
        return stored;
    }
    return undefined;
}
