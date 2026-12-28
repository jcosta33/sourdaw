import { type KneadClipState, type NoteBlob } from '#/modules/Knead/stores';
import { formatMidiNoteName } from '#/utils/noteNames';

export const KNEAD_ROW_HEIGHT = 24;
export const KNEAD_TIME_RULER_HEIGHT = 20;
export const KNEAD_PITCH_RAIL_WIDTH = 56;

const DEFAULT_PITCH_CENTER_CENTS = 6000;
const MIDI_NOTE_MIN = 0;
const MIDI_NOTE_MAX = 127;
const MIDI_NOTE_SPAN_CENTS = 100;
const KNEAD_PITCH_RAIL_RADIUS_SEMITONES = 32;
const KNEAD_TIME_TICK_STEPS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120] as const;
const KNEAD_MIN_TIME_TICK_SPACING_PX = 64;

export const averageKneadPitchCents = (blobs: KneadClipState['blobs']): number =>
    blobs.reduce((total, blob) => total + (blob.pitchCenterCents || DEFAULT_PITCH_CENTER_CENTS), 0) /
    (blobs.length || 1);

export const resolveKneadContourAverageCents = (kneadState: KneadClipState | undefined): number => {
    const average = kneadState ? averageKneadPitchCents(kneadState.blobs) : DEFAULT_PITCH_CENTER_CENTS;
    return average || DEFAULT_PITCH_CENTER_CENTS;
};

export type KneadPitchLane = {
    midiNote: number;
    label: string;
    centerY: number;
};

export type KneadPitchRailLane = {
    midiNote: number;
    label: string;
    offsetY: number;
};

export type KneadTimeTick = {
    seconds: number;
    label: string;
};

export type KneadPitchDescription = {
    detected: string;
    target: string;
    shift: string;
};

export const getKneadPitchOffsetY = (pitchCents: number, avgCents: number): number =>
    -((pitchCents - avgCents) / MIDI_NOTE_SPAN_CENTS) * KNEAD_ROW_HEIGHT;

export const getKneadPitchY = (pitchCents: number, avgCents: number, height: number): number =>
    height / 2 + getKneadPitchOffsetY(pitchCents, avgCents);

export const getKneadPitchLanes = (height: number, avgCents: number): KneadPitchLane[] => {
    const centerMidi = avgCents / MIDI_NOTE_SPAN_CENTS;
    const radius = Math.ceil((height / 2 + KNEAD_ROW_HEIGHT) / KNEAD_ROW_HEIGHT);
    const firstMidiNote = Math.max(MIDI_NOTE_MIN, Math.floor(centerMidi) - radius);
    const lastMidiNote = Math.min(MIDI_NOTE_MAX, Math.ceil(centerMidi) + radius);
    const lanes: KneadPitchLane[] = [];
    for (let midiNote = firstMidiNote; midiNote <= lastMidiNote; midiNote += 1) {
        const label = formatMidiNoteName(midiNote);
        if (!label) {
            continue;
        }
        const centerY = getKneadPitchY(midiNote * MIDI_NOTE_SPAN_CENTS, avgCents, height);
        if (centerY + KNEAD_ROW_HEIGHT / 2 <= 0 || centerY - KNEAD_ROW_HEIGHT / 2 >= height) {
            continue;
        }
        lanes.push({ midiNote, label, centerY });
    }
    return lanes;
};

export const getKneadPitchRailLanes = (avgCents: number): KneadPitchRailLane[] => {
    const centerMidi = avgCents / MIDI_NOTE_SPAN_CENTS;
    const firstMidiNote = Math.max(MIDI_NOTE_MIN, Math.floor(centerMidi) - KNEAD_PITCH_RAIL_RADIUS_SEMITONES);
    const lastMidiNote = Math.min(MIDI_NOTE_MAX, Math.ceil(centerMidi) + KNEAD_PITCH_RAIL_RADIUS_SEMITONES);
    const lanes: KneadPitchRailLane[] = [];
    for (let midiNote = firstMidiNote; midiNote <= lastMidiNote; midiNote += 1) {
        const label = formatMidiNoteName(midiNote);
        if (!label) {
            continue;
        }
        lanes.push({
            midiNote,
            label,
            offsetY: getKneadPitchOffsetY(midiNote * MIDI_NOTE_SPAN_CENTS, avgCents),
        });
    }
    return lanes;
};

export const getKneadTimeTickStep = (pixelsPerSecond: number): number => {
    const step = KNEAD_TIME_TICK_STEPS.find(
        (candidate) => candidate * pixelsPerSecond >= KNEAD_MIN_TIME_TICK_SPACING_PX
    );
    return step ?? 120;
};

const getKneadTimeTickPrecision = (step: number): number => {
    if (step >= 1) {
        return 0;
    }
    return Number.isInteger(step * 10) ? 1 : 2;
};

export const getKneadTimeTicks = (durationSeconds: number, pixelsPerSecond: number): KneadTimeTick[] => {
    const step = getKneadTimeTickStep(pixelsPerSecond);
    const precision = getKneadTimeTickPrecision(step);
    const tickCount = Math.max(0, Math.floor(durationSeconds / step + 1e-9));
    const ticks: KneadTimeTick[] = [];
    for (let index = 0; index <= tickCount; index += 1) {
        const seconds = index * step;
        ticks.push({ seconds, label: `${seconds.toFixed(precision)}s` });
    }
    return ticks;
};

const formatSignedCents = (cents: number): string => `${cents > 0 ? '+' : ''}${cents}¢`;

const formatPitchNote = (cents: number): string | null => {
    if (!Number.isFinite(cents)) {
        return null;
    }
    const midiNote = Math.round(cents / MIDI_NOTE_SPAN_CENTS);
    const label = formatMidiNoteName(midiNote);
    if (!label) {
        return null;
    }
    return `${label} ${formatSignedCents(Math.round(cents - midiNote * MIDI_NOTE_SPAN_CENTS))}`;
};

export const describeKneadPitch = (blob: NoteBlob): KneadPitchDescription | null => {
    const detectedCents = Number.isFinite(blob.originalPitchCenterCents)
        ? blob.originalPitchCenterCents
        : blob.pitchCenterCents;
    const targetCents = blob.pitchCenterCents;
    const detected = formatPitchNote(detectedCents);
    const target = formatPitchNote(targetCents);
    if (!detected || !target) {
        return null;
    }
    const shiftCents = Math.round(targetCents - detectedCents);
    const semitones = shiftCents / MIDI_NOTE_SPAN_CENTS;
    const shiftSign = shiftCents >= 0 ? '+' : '';
    const semitoneSign = semitones >= 0 ? '+' : '';
    return {
        detected,
        target,
        shift: `${shiftSign}${shiftCents}¢ (${semitoneSign}${semitones.toFixed(2)} st)`,
    };
};
