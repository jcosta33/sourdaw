import { describe, expect, it } from 'vitest';

import {
    canTrackReceiveMidi,
    resolveMidiOutputDestinationTrack,
    validateMidiOutputRoute,
    wouldCreateMidiOutputCycle,
    type MidiOutputRoutingTrack,
} from '../midiOutputRouting';

function track(
    id: string,
    kind: MidiOutputRoutingTrack['kind'] = 'midi',
    midiOutputTrackId: string | null = null
): MidiOutputRoutingTrack {
    return { id, kind, midiOutputTrackId };
}

describe('midiOutputRouting', () => {
    describe('canTrackReceiveMidi', () => {
        it('returns true only for midi tracks', () => {
            expect(canTrackReceiveMidi({ kind: 'midi' })).toBe(true);
            for (const kind of ['audio', 'bus', 'master', 'folder', 'vca']) {
                expect(canTrackReceiveMidi({ kind })).toBe(false);
            }
        });
    });

    describe('wouldCreateMidiOutputCycle', () => {
        it('returns true for a self-route', () => {
            const tracks = [track('a')];
            expect(wouldCreateMidiOutputCycle({ sourceTrackId: 'a', destinationTrackId: 'a', tracks })).toBe(true);
        });

        it('returns true for a direct 2-node cycle A <-> B', () => {
            const tracks = [track('a'), track('b', 'midi', 'a')];
            expect(wouldCreateMidiOutputCycle({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toBe(true);
        });

        it('returns true for a 3-node cycle A -> B -> C -> A', () => {
            const tracks = [track('a'), track('b', 'midi', 'c'), track('c', 'midi', 'a')];
            expect(wouldCreateMidiOutputCycle({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toBe(true);
        });

        it('returns false for an acyclic chain A -> B -> C', () => {
            const tracks = [track('a'), track('b', 'midi', 'c'), track('c')];
            expect(wouldCreateMidiOutputCycle({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toBe(false);
        });

        it('terminates safely on a pre-existing corrupt cycle not involving sourceTrackId', () => {
            const tracks = [track('a'), track('b', 'midi', 'c'), track('c', 'midi', 'b')];
            expect(wouldCreateMidiOutputCycle({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toBe(false);
        });
    });

    describe('validateMidiOutputRoute', () => {
        it('accepts a valid route to another midi track', () => {
            const tracks = [track('a'), track('b')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toEqual({
                ok: true,
            });
        });

        it('accepts a valid chained route A -> B -> C', () => {
            const tracks = [track('a'), track('b', 'midi', 'c'), track('c')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toEqual({
                ok: true,
            });
        });

        it('refuses missing source track', () => {
            const tracks = [track('b')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'missing', destinationTrackId: 'b', tracks })).toEqual({
                ok: false,
                reason: 'Track "missing" was not found',
            });
        });

        it('refuses non-MIDI source track', () => {
            const tracks = [track('a', 'audio'), track('b')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toEqual({
                ok: false,
                reason: 'Track "a" cannot send MIDI',
            });
        });

        it('refuses routing a track to itself', () => {
            const tracks = [track('a')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'a', tracks })).toEqual({
                ok: false,
                reason: 'A track cannot route MIDI output to itself',
            });
        });

        it('refuses missing destination track', () => {
            const tracks = [track('a')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'missing', tracks })).toEqual({
                ok: false,
                reason: 'Destination track "missing" was not found',
            });
        });

        it.each(['audio', 'bus', 'master', 'folder', 'vca'])('refuses %s destination track', (kind) => {
            const tracks = [track('a'), track('b', kind)];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks })).toEqual({
                ok: false,
                reason: 'Destination track "b" cannot receive MIDI',
            });
        });

        it('refuses direct and indirect routing cycles', () => {
            const twoNode = [track('a'), track('b', 'midi', 'a')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks: twoNode })).toEqual({
                ok: false,
                reason: 'Routing MIDI from "a" to "b" would create a routing cycle',
            });

            const threeNode = [track('a'), track('b', 'midi', 'c'), track('c', 'midi', 'a')];
            expect(validateMidiOutputRoute({ sourceTrackId: 'a', destinationTrackId: 'b', tracks: threeNode })).toEqual(
                {
                    ok: false,
                    reason: 'Routing MIDI from "a" to "b" would create a routing cycle',
                }
            );
        });
    });

    describe('resolveMidiOutputDestinationTrack', () => {
        it('returns sourceTrack when midiOutputTrackId is null or undefined', () => {
            const a = track('a');
            const tracks = [a];
            expect(resolveMidiOutputDestinationTrack(tracks, a)).toBe(a);
            const unrouted = { id: 'u', kind: 'midi' };
            expect(resolveMidiOutputDestinationTrack([unrouted], unrouted)).toBe(unrouted);
        });

        it('resolves a direct route A -> B', () => {
            const a = track('a', 'midi', 'b');
            const b = track('b');
            expect(resolveMidiOutputDestinationTrack([a, b], a)).toBe(b);
        });

        it('resolves a chained route A -> B -> C', () => {
            const a = track('a', 'midi', 'b');
            const b = track('b', 'midi', 'c');
            const c = track('c');
            expect(resolveMidiOutputDestinationTrack([a, b, c], a)).toBe(c);
        });

        it('returns null for a self-route, 2-node cycle, or 3-node cycle', () => {
            const self = track('a', 'midi', 'a');
            expect(resolveMidiOutputDestinationTrack([self], self)).toBeNull();

            const twoA = track('a', 'midi', 'b');
            const twoB = track('b', 'midi', 'a');
            expect(resolveMidiOutputDestinationTrack([twoA, twoB], twoA)).toBeNull();

            const threeA = track('a', 'midi', 'b');
            const threeB = track('b', 'midi', 'c');
            const threeC = track('c', 'midi', 'a');
            expect(resolveMidiOutputDestinationTrack([threeA, threeB, threeC], threeA)).toBeNull();
        });

        it('returns null for a pre-existing corrupt cycle downstream', () => {
            const a = track('a', 'midi', 'b');
            const b = track('b', 'midi', 'c');
            const c = track('c', 'midi', 'b');
            expect(resolveMidiOutputDestinationTrack([a, b, c], a)).toBeNull();
        });

        it('returns null for a missing destination or non-MIDI destination', () => {
            const aMissing = track('a', 'midi', 'missing');
            expect(resolveMidiOutputDestinationTrack([aMissing], aMissing)).toBeNull();

            for (const kind of ['audio', 'bus', 'master', 'folder', 'vca']) {
                const aNonMidi = track('a', 'midi', 'dest');
                const dest = track('dest', kind);
                expect(resolveMidiOutputDestinationTrack([aNonMidi, dest], aNonMidi)).toBeNull();
            }
        });

        it('returns null when a direct destination or intermediate hop is disabled', () => {
            const directSrc = track('a', 'midi', 'b');
            const disabledDirect = { ...track('b'), disabled: true };
            expect(resolveMidiOutputDestinationTrack([directSrc, disabledDirect], directSrc)).toBeNull();

            const chainedSrc = track('a', 'midi', 'b');
            const disabledHop = { ...track('b', 'midi', 'c'), disabled: true };
            const activeDest = track('c');
            expect(resolveMidiOutputDestinationTrack([chainedSrc, disabledHop, activeDest], chainedSrc)).toBeNull();
        });
    });
});
