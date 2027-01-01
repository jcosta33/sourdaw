import './scheduleMidiNotesMocks';

import { vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { applyNoteExpression, ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import { midiClip, midiTrack } from './scheduleMidiNotesHarness';

export function fermenterStripWithControls() {
    const noteOn = vi.fn();
    const noteOff = vi.fn();
    vi.mocked(ensureTrackStrip).mockImplementation(
        () =>
            ({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: [
                    {
                        type: 'fermenter',
                        deviceId: 'device-1',
                        fermenterControls: { ready: true, noteOn, noteOff, noteExpression: vi.fn() },
                    },
                ],
            }) as never
    );
    return { noteOn, noteOff };
}

export function scheduleFermenterNotes(notes: Record<string, unknown>[], clip: Record<string, unknown> = {}) {
    const track = midiTrack({
        clips: [midiClip(clip)],
        devices: [{ id: 'device-1', type: 'fermenter' }],
    });
    (trackStore as { value: unknown }).value = { tracks: [track] };
    (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };
}

/** What the engine was asked to apply, as frame and expression, in the order it was asked. */
export function appliedExpression() {
    return vi.mocked(applyNoteExpression).mock.calls.map(([input]) => ({
        sampleFrame: input.sampleFrame,
        expression: input.expression,
        bendRangeSemitones: input.bendRangeSemitones,
    }));
}

/** The voice each update was addressed to, in the order the engine was asked. */
export function appliedAddress() {
    return vi.mocked(applyNoteExpression).mock.calls.map(([input]) => ({
        trackId: input.trackId,
        note: input.note,
        channel: input.channel,
    }));
}

export const frameAt = (seconds: number) => Math.round(seconds * 48_000);

/** The points of one curve, one every `spacingBeats`, valued by their index so each is distinct. */
export function denseCurve(count: number, spacingBeats: number) {
    return Array.from({ length: count }, (_, index) => ({
        offsetBeats: (index + 1) * spacingBeats,
        value: index % 128,
    }));
}
