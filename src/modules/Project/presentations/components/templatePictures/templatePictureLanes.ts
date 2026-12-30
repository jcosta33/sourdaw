/** A picture shows two bars: beats run from 0 to 8, left to right. */
export const PICTURE_BEATS = 8;

export type PictureNote = readonly [start: number, length: number, pitch: number];
export type PicturePhrase = readonly [start: number, end: number, level: number];
export type PicturePoint = readonly [beat: number, level: number];
export type PicturePoints = readonly [PicturePoint, ...PicturePoint[]];
type Arc = [PicturePoint, PicturePoint, PicturePoint, PicturePoint];

type LaneBase = {
    /** Name of the track this lane stands for. */
    track: string;
    /** Height of the lane relative to the others. */
    size: number;
};

export type HitLane = LaneBase & { kind: 'hit'; at: readonly number[]; opacity: number; width: number };
export type NotesLane = LaneBase & {
    kind: 'notes';
    notes: readonly PictureNote[];
    opacity: number;
    thickness: number;
};
export type VoiceLane = LaneBase & {
    kind: 'voice';
    phrases: readonly PicturePhrase[];
    seed: number;
    opacity: number;
};
export type SwellLane = LaneBase & {
    kind: 'swell';
    points: PicturePoints;
    opacity: number;
    lines: number;
    ripple: number;
    phase: number;
};
/** A level that dips on every beat, as a sidechained pad does. */
export type PumpLane = LaneBase & { kind: 'pump' };
/** Vinyl crackle: single specks. */
export type ScatterLane = LaneBase & { kind: 'scatter'; seed: number };
/** Tape hiss: an unbroken run of short strokes. */
export type GrainLane = LaneBase & {
    kind: 'grain';
    seed: number;
    step: number;
    least: number;
    spread: number;
    opacity: number;
};

export type TemplatePictureLane = HitLane | NotesLane | VoiceLane | SwellLane | PumpLane | ScatterLane | GrainLane;

export type TemplatePicture = {
    colour: string;
    summary: string;
    lanes: readonly TemplatePictureLane[];
};

export function every(step: number, from = 0): number[] {
    const count = Math.ceil((PICTURE_BEATS - from) / step);
    return Array.from({ length: count }, (_, index) => from + index * step);
}

/** Evenly spaced notes that walk through `pitches` again and again. */
export function run(step: number, length: number, pitches: readonly [number, ...number[]], from = 0): PictureNote[] {
    return every(step, from).map((start, index) => [start, length, pitches[index % pitches.length] ?? pitches[0]]);
}

export function stack(notes: readonly PictureNote[], intervals: readonly number[]): PictureNote[] {
    return intervals.flatMap((interval) =>
        notes.map(([start, length, pitch]): PictureNote => [start, length, pitch + interval])
    );
}

export function arc(rise: number, fall: number, floor = 0.12): Arc {
    return [
        [0, floor],
        [rise, 0.95],
        [fall, 0.95],
        [PICTURE_BEATS, floor],
    ];
}

type HitStyle = { opacity?: number; width?: number };

export function hit(track: string, at: readonly number[], { opacity = 1, width = 2.2 }: HitStyle = {}): HitLane {
    return { kind: 'hit', track, size: 8, at, opacity, width };
}

type NotesStyle = { size?: number; opacity?: number; thickness?: number };

export function notes(
    track: string,
    { size = 13, opacity = 1, thickness = 2.4 }: NotesStyle,
    ...list: PictureNote[]
): NotesLane {
    return { kind: 'notes', track, size, notes: list, opacity, thickness };
}

type VoiceStyle = { seed: number; size?: number; opacity?: number };

export function voice(
    track: string,
    { seed, size = 20, opacity = 1 }: VoiceStyle,
    ...phrases: PicturePhrase[]
): VoiceLane {
    return { kind: 'voice', track, size, phrases, seed, opacity };
}

type SwellStyle = { size?: number; opacity?: number; lines?: number; ripple?: number; phase?: number };

export function swell(
    track: string,
    { size = 20, opacity = 1, lines = 4, ripple = 0, phase = 0 }: SwellStyle,
    ...points: [PicturePoint, ...PicturePoint[]]
): SwellLane {
    return { kind: 'swell', track, size, points, opacity, lines, ripple, phase };
}
