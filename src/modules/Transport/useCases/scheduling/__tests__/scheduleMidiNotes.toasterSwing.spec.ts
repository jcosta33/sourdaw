import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { ensureTrackStrip, getCompensationDelay, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat } from '#/modules/Automation/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    it('applies the parent Toaster swing lane to live child-note timing', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            automationMode: 'read',
            devices: [
                {
                    id: 'toaster',
                    type: 'toaster',
                    parameterValues: {},
                },
                { id: 'toaster-b', type: 'toaster', parameterValues: {} },
            ],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'yeast', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1.25, duration: 0.25, velocity: 100 }],
            },
        };
        (automationStore as { value: unknown }).value = {
            lanes: [
                {
                    id: 'other-swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster-b:swing',
                    enabled: true,
                },
                {
                    id: 'swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster:swing',
                    enabled: true,
                },
            ],
        };
        vi.mocked(getAutomationValueAtBeat).mockImplementation((laneId) => (laneId === 'swing-lane' ? 0.4 : 1));
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: (() => {
                        if (trackId === 'toaster-parent') {
                            return [
                                {
                                    deviceId: 'toaster',
                                    type: 'toaster',
                                    toasterControls: { ready: true, noteOn: toasterNoteOn },
                                },
                            ];
                        }
                        return [];
                    })(),
                }) as never
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalled();
        expect(toasterNoteOn.mock.calls[0]?.[3]).toBe(31_200);
    });

    it('admits a relocated parent-swung note on its compensated audible onset', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            automationMode: 'read',
            devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'yeast', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1.25, duration: 0.25, velocity: 100 }],
            },
        };
        (automationStore as { value: unknown }).value = {
            lanes: [
                {
                    id: 'swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster:swing',
                    enabled: true,
                },
            ],
        };
        vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.4);
        vi.mocked(getCompensationDelay).mockReturnValue(-0.02);
        vi.mocked(getCurrentTime).mockReturnValue(1);
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: (() => {
                        if (trackId === 'toaster-parent') {
                            return [
                                {
                                    deviceId: 'toaster',
                                    type: 'toaster',
                                    toasterControls: { ready: true, noteOn: toasterNoteOn },
                                },
                            ];
                        }
                        return [];
                    })(),
                }) as never
        );

        await scheduleMidiNotes(1.25, 1.5, 1.25, new Set<string>(), [], defaultTransportState, 120, undefined, true);

        expect(toasterNoteOn).toHaveBeenCalledOnce();
        expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, 48_240);
    });
});
