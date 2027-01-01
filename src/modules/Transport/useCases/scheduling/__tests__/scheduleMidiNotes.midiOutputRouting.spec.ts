import '../../../__tests__/scheduleMidiNotesMocks';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipControllerRestore } from '#/modules/MIDI/useCases';

import {
    engineStub,
    midiClip,
    midiTrack,
    realMidiUseCases,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { hasStoredControllersTrackMuteWithheld } from '../../../services/storedControllerEngagement';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe('MIDI output routing', () => {
        function levainControls(noteOn = vi.fn()) {
            return {
                ready: true,
                noteOn,
                noteOff: vi.fn(),
                noteExpression: vi.fn(),
                handleCc: vi.fn(),
            };
        }

        function levainNode(deviceId: string, noteOn = vi.fn()) {
            return { type: 'levain', deviceId, levainControls: levainControls(noteOn) };
        }

        it('voices a routed source on the destination worklet and not on the source instrument', async () => {
            const sourceNoteOn = vi.fn();
            const destinationNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                devices: [{ id: 'levain-source', type: 'levain' }],
                midiOutputTrackId: 'destination',
            });
            const destination = midiTrack({
                id: 'destination',
                devices: [{ id: 'levain-destination', type: 'levain' }],
            });
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'source') {
                    return [levainNode('levain-source', sourceNoteOn)];
                }
                return [levainNode('levain-destination', destinationNoteOn)];
            };
            (trackStore as { value: unknown }).value = { tracks: [source, destination] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(destinationNoteOn).toHaveBeenCalledExactlyOnceWith(60, 100, 0, {
                channel: 0,
                articulationId: undefined,
            });
            expect(sourceNoteOn).not.toHaveBeenCalled();
        });

        it('follows a MIDI route chain to the instrument at its end', async () => {
            const destinationNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                midiOutputTrackId: 'middle',
            });
            const middle = midiTrack({ id: 'middle', midiOutputTrackId: 'destination' });
            const destination = midiTrack({
                id: 'destination',
                devices: [{ id: 'levain-destination', type: 'levain' }],
            });
            engineStub.nodesFor = () => [levainNode('levain-destination', destinationNoteOn)];
            (trackStore as { value: unknown }).value = { tracks: [source, middle, destination] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0, duration: 0.5, velocity: 90 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(destinationNoteOn).toHaveBeenCalledExactlyOnceWith(64, 90, 0, {
                channel: 0,
                articulationId: undefined,
            });
        });

        it.each([
            ['a missing destination', 'missing', 'midi'],
            ['a non-MIDI destination', 'destination', 'audio'],
            ['a disabled destination', 'destination', 'midi'],
            ['a self route', 'source', 'midi'],
            ['a cycle', 'second', 'midi'],
        ])('stays silent on %s', async (_name, midiOutputTrackId, destinationKind) => {
            const sourceNoteOn = vi.fn();
            const secondNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                devices: [{ id: 'levain-source', type: 'levain' }],
                midiOutputTrackId,
            });
            const destination = midiTrack({
                id: 'destination',
                kind: destinationKind,
                disabled: destinationKind === 'midi' && midiOutputTrackId === 'destination',
                devices: [{ id: 'levain-destination', type: 'levain' }],
            });
            const second = midiTrack({
                id: 'second',
                devices: [{ id: 'levain-second', type: 'levain' }],
                midiOutputTrackId: midiOutputTrackId === 'second' ? 'source' : null,
            });
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'source') {
                    return [levainNode('levain-source', sourceNoteOn)];
                }
                if (trackId === 'second') {
                    return [levainNode('levain-second', secondNoteOn)];
                }
                return [levainNode('levain-destination')];
            };
            (trackStore as { value: unknown }).value = {
                tracks: midiOutputTrackId === 'second' ? [source, second] : [source, destination],
            };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(sourceNoteOn).not.toHaveBeenCalled();
            expect(secondNoteOn).not.toHaveBeenCalled();
        });

        it('withholds a disabled routed destination and chases its stored controllers when enabled', async () => {
            vi.mocked(projectClipControllerRestore).mockImplementation(realMidiUseCases.projectClipControllerRestore);
            const handleCc = vi.fn();
            const noteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                midiOutputTrackId: 'destination',
            });
            let destinationDisabled = true;
            const setTracks = () => {
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        source,
                        midiTrack({
                            id: 'destination',
                            disabled: destinationDisabled,
                            devices: [{ id: 'lev-1', type: 'levain', parameterValues: {} }],
                        }),
                    ],
                };
            };
            setTracks();
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'destination') {
                    return [
                        {
                            type: 'levain',
                            deviceId: 'lev-1',
                            levainControls: {
                                ready: true,
                                noteOn,
                                noteOff: vi.fn(),
                                noteExpression: vi.fn(),
                                handleCc,
                            },
                        },
                    ];
                }
                return [];
            };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
                ccByClipId: {
                    'clip-1': [{ id: 'cc1', controller: 64, value: 127, beat: 0.5, channel: 0 }],
                },
            };

            await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOn).not.toHaveBeenCalled();
            expect(handleCc).not.toHaveBeenCalled();
            expect(hasStoredControllersTrackMuteWithheld('source')).toBe(true);
            expect(hasStoredControllersTrackMuteWithheld('destination')).toBe(true);

            destinationDisabled = false;
            setTracks();
            await scheduleMidiNotes(1, 2, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(handleCc).toHaveBeenCalledWith(64, 127, 24_000, true);
            expect(noteOn).not.toHaveBeenCalled();
        });

        it('lets the route win over the source track frozen buffer', async () => {
            const destinationNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                devices: [{ id: 'levain-source', type: 'levain' }],
                midiOutputTrackId: 'destination',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-source' },
            });
            const destination = midiTrack({
                id: 'destination',
                devices: [{ id: 'levain-destination', type: 'levain' }],
            });
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'source') {
                    return [levainNode('levain-source')];
                }
                return [levainNode('levain-destination', destinationNoteOn)];
            };
            (trackStore as { value: unknown }).value = { tracks: [source, destination] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(destinationNoteOn).toHaveBeenCalledExactlyOnceWith(60, 100, 0, {
                channel: 0,
                articulationId: undefined,
            });
            expect(vi.mocked(scheduleFrozenTrack)).not.toHaveBeenCalled();
        });

        it('keeps a frozen destination’s own buffer while suppressing its inbound routed MIDI', async () => {
            const destinationNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                devices: [{ id: 'levain-source', type: 'levain' }],
                midiOutputTrackId: 'destination',
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-source' },
            });
            const destination = midiTrack({
                id: 'destination',
                devices: [{ id: 'levain-destination', type: 'levain' }],
                freezeState: { status: 'frozen', frozenBufferId: 'frozen-destination' },
            });
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'source') {
                    return [levainNode('levain-source')];
                }
                return [levainNode('levain-destination', destinationNoteOn)];
            };
            (trackStore as { value: unknown }).value = { tracks: [source, destination] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(destinationNoteOn).not.toHaveBeenCalled();
            const frozenTrackIds = vi.mocked(scheduleFrozenTrack).mock.calls.map(([track]) => track.id);
            expect(frozenTrackIds).toEqual(['destination']);
        });

        it('sounds a routed source on the destination pad of a Toaster host', async () => {
            const toasterNoteOn = vi.fn();
            const source = midiTrack({
                id: 'source',
                clips: [midiClip()],
                devices: [{ id: 'levain-source', type: 'levain' }],
                midiOutputTrackId: 'pad',
            });
            const host = midiTrack({
                id: 'host',
                kind: 'folder',
                devices: [{ id: 'toaster-1', type: 'toaster' }],
            });
            const pad = midiTrack({
                id: 'pad',
                parentId: 'host',
                devices: [{ id: 'levain-pad', type: 'levain' }],
            });
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'host') {
                    return [
                        {
                            type: 'toaster',
                            deviceId: 'toaster-1',
                            toasterControls: {
                                ready: true,
                                noteOn: toasterNoteOn,
                                noteOff: vi.fn(),
                                handleCc: vi.fn(),
                            },
                        },
                    ];
                }
                if (trackId === 'source') {
                    return [levainNode('levain-source')];
                }
                return [levainNode('levain-pad')];
            };
            (trackStore as { value: unknown }).value = { tracks: [source, host, pad] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).toHaveBeenCalledExactlyOnceWith(0, 100, 60, 0);
        });
    });
});
