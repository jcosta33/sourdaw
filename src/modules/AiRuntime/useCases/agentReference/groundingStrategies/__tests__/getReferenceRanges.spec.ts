import { describe, expect, it } from 'vitest';

import { findAgentReferenceNameSpans } from '../../findAgentReferenceNameSpans';
import { getNamedReferenceSpans } from '../getNamedReferenceSpans';
import { getReferenceRanges } from '../getReferenceRanges';

/**
 * The continuation, anchor and bridge paths read a name's range exactly as admission does: through the
 * shared finder, so one name is never two things on two paths (#7565).
 */

function admissionRanges(text: string, name: string) {
    return findAgentReferenceNameSpans(text, name, 'exact', []).map(({ start, end }) => ({ start, end }));
}

describe('getReferenceRanges reads a name as the shared finder does', () => {
    it.each([
        ['mute Bobs Guitar', "Bob's Guitar", 'an apostrophe the text leaves out'],
        ['mute Guitar2', 'Guitar 2', 'a space the text leaves out before a figure'],
        ['mute Cafe', 'Café', 'a diacritic the text leaves out'],
        ['mute hi_hat', 'Hi-Hat', 'an underscore for a dash'],
        ['mute Lead–Vox', 'Lead Vox', 'a dash for a space'],
    ])('finds the range admission finds in "%s" for %s', (text, name) => {
        const expected = admissionRanges(text, name);

        expect(expected).not.toEqual([]);
        expect(getReferenceRanges(text, name)).toEqual(expected);
    });

    it.each([
        ['mute Bassguitar', 'Bass Guitar'],
        ['mute Guitar 3', 'Guitar 2'],
        ['mute Drum', 'Drums'],
    ])('finds no range in "%s" for %s, which admission refuses', (text, name) => {
        expect(admissionRanges(text, name)).toEqual([]);
        expect(getReferenceRanges(text, name)).toEqual([]);
    });
});

describe('getReferenceRanges states a lone indexed track by its name without the index', () => {
    it.each([['mute kick'], ['mute Kick']])('finds the name in "%s" for 01 Kick', (text) => {
        expect(getReferenceRanges(text, '01 Kick')).toEqual([{ start: 5, end: 9 }]);
    });
});

describe('getNamedReferenceSpans reads names as the shared finder does', () => {
    it('spans a folded name once, on the range admission finds, under the track id', () => {
        const text = 'set Drums to -6 dB, Bobs Guitar to -3 dB';
        const [expected] = admissionRanges(text, "Bob's Guitar");

        const spans = getNamedReferenceSpans(text, [
            { id: 'track-drums', name: 'Drums' },
            { id: 'track-guitar', name: "Bob's Guitar" },
        ]);

        expect(spans.toSorted((left, right) => left.start - right.start)).toEqual([
            { start: text.indexOf('Drums'), end: text.indexOf('Drums') + 'Drums'.length, id: 'track-drums' },
            { ...expected, id: 'track-guitar' },
        ]);
    });
});

describe('getNamedReferenceSpans gives a range to the name that states it most closely', () => {
    const kick = { id: 'kick', name: 'Kick' };
    const indexedKick = { id: 'k01', name: '01 Kick' };
    const secondIndexedKick = { id: 'k02', name: '02 Kick' };

    describe.each([
        ['Kick listed first', [kick, indexedKick]],
        ['01 Kick listed first', [indexedKick, kick]],
    ])('with %s', (_order, objects) => {
        it.each([
            ['mute Kick', { start: 5, end: 9, id: kick.id }],
            ['mute kick', { start: 5, end: 9, id: kick.id }],
            ['mute 01 Kick', { start: 5, end: 12, id: indexedKick.id }],
        ])('reads "%s" beside Kick and 01 Kick as %o', (text, expected) => {
            expect(getNamedReferenceSpans(text, objects)).toEqual([expected]);
        });
    });

    it.each([
        ['01 Kick listed first', [indexedKick, secondIndexedKick]],
        ['02 Kick listed first', [secondIndexedKick, indexedKick]],
    ])('gives "mute Kick" to neither 01 Kick nor 02 Kick, which read it equally, with %s', (_order, objects) => {
        expect(getNamedReferenceSpans('mute Kick', objects)).toEqual([]);
    });

    it('gives "mute kick" to a lone 01 Kick, which is stated by its name without the index', () => {
        expect(getNamedReferenceSpans('mute kick', [indexedKick])).toEqual([{ start: 5, end: 9, id: indexedKick.id }]);
    });

    const drums = { id: 'track-drums', name: 'Drums' };
    const secondDrums = { id: 'track-drums-2', name: 'Drums' };
    const renamedDrums = { ...secondDrums, name: 'Percussion' };

    it.each([
        ['the first Drums listed first', [drums, secondDrums]],
        ['the second Drums listed first', [secondDrums, drums]],
    ])('gives "mute Drums" to neither of two tracks named Drums, with %s', (_order, objects) => {
        expect(getNamedReferenceSpans('mute Drums', objects)).toEqual([]);
    });

    it.each([
        ['Drums listed first', [drums, renamedDrums]],
        ['the renamed track listed first', [renamedDrums, drums]],
    ])('gives "mute Drums" to Drums once the other is renamed, with %s', (_order, objects) => {
        expect(getNamedReferenceSpans('mute Drums', objects)).toEqual([{ start: 5, end: 10, id: drums.id }]);
    });

    it('keeps a shorter reading inside a tied range from taking it', () => {
        const objects = [
            { id: 'track-snare-1', name: 'Snare Drum' },
            { id: 'track-snare-2', name: 'Snare Drum' },
            { id: 'track-drum', name: 'Drum' },
        ];

        expect(getNamedReferenceSpans('mute Snare Drum', objects)).toEqual([]);
    });

    const wideDrum = { id: 'w', name: 'Drum Large Unit Extra' };
    const tiedKickSnareDrumA = { id: 't1', name: 'Kick Snare Drum' };
    const tiedKickSnareDrumB = { id: 't2', name: 'Kick Snare Drum' };
    const shortKickSnare = { id: 's', name: 'Kick Snare' };

    it.each([
        ['the wide reading listed first', [wideDrum, tiedKickSnareDrumA, tiedKickSnareDrumB, shortKickSnare]],
        ['the tied readings listed first', [tiedKickSnareDrumA, tiedKickSnareDrumB, wideDrum, shortKickSnare]],
    ])(
        'keeps a shorter reading inside a tied range from taking it when a longer overlap shadows it, with %s',
        (_order, objects) => {
            expect(getNamedReferenceSpans('mute Kick Snare Drum Large Unit Extra', objects)).toEqual([
                { start: 16, end: 37, id: wideDrum.id },
            ]);
        }
    );

    const tiedSnareDrumRoomA = { id: 't1', name: 'Snare Drum Room' };
    const tiedSnareDrumRoomB = { id: 't2', name: 'Snare Drum Room' };
    const overlappingKickSnare = { id: 's', name: 'Kick Snare' };

    it.each([
        ['the tied readings listed first', [tiedSnareDrumRoomA, tiedSnareDrumRoomB, overlappingKickSnare]],
        ['the overlapping reading listed first', [overlappingKickSnare, tiedSnareDrumRoomA, tiedSnareDrumRoomB]],
    ])('keeps a shorter reading overlapping a tied range from taking it, with %s', (_order, objects) => {
        expect(getNamedReferenceSpans('mute Kick Snare Drum Room', objects)).toEqual([]);
    });

    const kickDrumA = { id: 'a', name: 'Kick Drum' };
    const kickDrumB = { id: 'b', name: 'Kick Drum' };
    const drumCafe = { id: 'c', name: 'Drum Cafe' };

    it.each([
        ['the tied readings first', [kickDrumA, kickDrumB, drumCafe]],
        ['the unique reading first', [drumCafe, kickDrumA, kickDrumB]],
        ['the unique reading between them', [kickDrumA, drumCafe, kickDrumB]],
    ])('keeps the unique partially overlapping reading beside a tied range, with %s', (_order, objects) => {
        expect(getNamedReferenceSpans('mute Kick Drum Cafe', objects)).toEqual([
            { start: 10, end: 19, id: drumCafe.id },
        ]);
    });

    const bassObject = { id: 'bass', name: 'Bass' };
    const drumsObject = { id: 'drums', name: 'Drums' };
    const bassDrumsObject = { id: 'bass-drums', name: 'Bass Drums' };

    it.each([
        ['Bass listed first', [bassObject, drumsObject, bassDrumsObject]],
        ['Bass Drums listed first', [bassDrumsObject, bassObject, drumsObject]],
    ])('reads the sibling list "mute Bass & Drums" as Bass and Drums, with %s', (_order, objects) => {
        expect(
            getNamedReferenceSpans('mute Bass & Drums', objects).toSorted((left, right) => left.start - right.start)
        ).toEqual([
            { start: 5, end: 9, id: bassObject.id },
            { start: 12, end: 17, id: drumsObject.id },
        ]);
    });
});
