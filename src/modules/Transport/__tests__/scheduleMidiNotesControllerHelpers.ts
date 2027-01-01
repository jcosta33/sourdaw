import './scheduleMidiNotesMocks';

import { vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import {
    projectClipControllerEvents,
    projectClipControllerRestore,
    projectClipMidiEvents,
} from '#/modules/MIDI/useCases';

import { engineStub, midiClip, midiTrack, realMidiUseCases } from './scheduleMidiNotesHarness';

export const BEAT_FRAMES = 24_000;

export function storedController(id: string, controller: number, value: number, beat: number, channel = 0) {
    return { id, controller, value, beat, channel };
}

export function stripWith(deviceNode: Record<string, unknown>) {
    engineStub.nodesFor = () => [deviceNode];
}

/** Route the projections to the real ones the composition root injects (loaded once, at the top of the file). */
export function useRealProjections() {
    vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
    vi.mocked(projectClipControllerEvents).mockImplementation(realMidiUseCases.projectClipControllerEvents);
    vi.mocked(projectClipControllerRestore).mockImplementation(realMidiUseCases.projectClipControllerRestore);
}

export function loadTrack(deviceType: string, deviceId: string, midi: Record<string, unknown>) {
    const track = midiTrack({ clips: [midiClip()], devices: [{ id: deviceId, type: deviceType }] });
    (trackStore as { value: unknown }).value = { tracks: [track] };
    (midiStore as { value: unknown }).value = midi;
}
