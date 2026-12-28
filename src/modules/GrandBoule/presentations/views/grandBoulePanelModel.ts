import { type TemperamentIndex } from '../../stores/grandBouleStore';

import type { defaultTrackState } from '#/modules/Arrangement/stores';

/**
 * Narrow a `MidiPedalCcPayload.value` (`number | boolean`) to a continuous
 * 0..1 position for the sustain pedal (CC64). A boolean maps to its extremes;
 * the use case clamps the number into range.
 */
export const pedalContinuous = (value: number | boolean): number => {
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    return value;
};

/**
 * Narrow a `MidiPedalCcPayload.value` to an on/off state for the binary pedals
 * (CC66 sostenuto, CC67 una corda). A number is engaged past the MIDI-standard
 * half-way point.
 */
export const pedalEngaged = (value: number | boolean): boolean => {
    if (typeof value === 'boolean') {
        return value;
    }
    return value >= 0.5;
};

export const TEMPERAMENT_OPTIONS = [
    { value: 0 as TemperamentIndex, label: 'Equal' },
    { value: 1 as TemperamentIndex, label: 'Werckmeister III' },
    { value: 2 as TemperamentIndex, label: 'Kirnberger III' },
    { value: 3 as TemperamentIndex, label: 'Vallotti' },
    { value: 4 as TemperamentIndex, label: 'Young II' },
    { value: 5 as TemperamentIndex, label: 'Meantone ¼' },
] as const;

export const EDITOR_SECTIONS = [
    { id: 'performance', label: 'Performance' },
    { id: 'morph', label: 'Morph' },
    { id: 'calibration', label: 'MIDI Calibration' },
    { id: 'per-note', label: 'Per-note' },
] as const;

export type EditorSection = (typeof EDITOR_SECTIONS)[number]['id'];

export const MICROPHONE_POSITIONS = [
    { value: 0, label: 'Close' },
    { value: 1, label: 'Player' },
    { value: 2, label: 'Room' },
] as const;

export function mergeDisplayNotes(
    externalNotes: ReadonlyMap<number, number>,
    previewNotes: ReadonlyMap<object, { midiNote: number; velocity: number }>
): ReadonlyMap<number, number> {
    const activeNotes = new Map(externalNotes);
    for (const { midiNote, velocity } of previewNotes.values()) {
        activeNotes.set(midiNote, velocity);
    }
    return activeNotes;
}

export function findProjectDevice(tracks: typeof defaultTrackState.tracks, deviceId: string) {
    for (const track of tracks) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device) {
            return { trackId: track.id, projectParameterValues: device.parameterValues };
        }
    }
    return { trackId: undefined, projectParameterValues: undefined };
}

export function velocityCurveReadout(velocityCurve: number): string {
    if (velocityCurve < 0.95) {
        return 'soft';
    }
    if (velocityCurve > 1.05) {
        return 'hard';
    }
    return 'linear';
}
