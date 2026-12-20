import { describe, expect, it } from 'vitest';

import { findAgentReferenceNameSpans } from '../findAgentReferenceNameSpans';

const LINE_ENDINGS = [
    { label: 'LF', value: '\n' },
    { label: 'CR', value: '\r' },
    { label: 'CRLF', value: '\r\n' },
];

describe('findAgentReferenceNameSpans number forms', () => {
    it('finds a single-word plural name as a number-form span when number forms are allowed', () => {
        expect(findAgentReferenceNameSpans('mute the drum', 'Drums', 'with-number-forms', [])).toEqual([
            { start: 9, end: 13, closeness: 'number-form' },
        ]);
    });

    it('finds nothing for that singular text when only exact forms are allowed', () => {
        expect(findAgentReferenceNameSpans('mute the drum', 'Drums', 'exact', [])).toEqual([]);
    });

    it('finds a multi-word name whose final word is in the other number', () => {
        expect(findAgentReferenceNameSpans('mute the lead vocal', 'Lead Vocals', 'with-number-forms', [])).toEqual([
            { start: 9, end: 19, closeness: 'number-form' },
        ]);
    });

    it('returns an indexed span and an unindexed span of one name in text order', () => {
        const spans = findAgentReferenceNameSpans('rename Kick to 02 Kick', '02 Kick', 'with-number-forms', [
            'Kick',
            'Snare',
        ]);

        expect(spans.map((span) => span.start)).toEqual([7, 15]);
    });

    it('keeps the indexed span before the unindexed one that starts with it', () => {
        expect(findAgentReferenceNameSpans('02, 02', '02 02', 'exact', [])).toEqual([
            { start: 0, end: 6, closeness: 'folded' },
            { start: 0, end: 2, closeness: 'without-index' },
            { start: 4, end: 6, closeness: 'without-index' },
        ]);
    });
});

describe('findAgentReferenceNameSpans unindexed names', () => {
    it.each([
        {
            request: 'delay snare ten ms',
            digitRequest: 'delay snare 10 ms',
            name: '03 Snare',
            otherName: '01 Kick',
            start: 6,
            end: 11,
        },
        {
            request: 'set kick five percent',
            digitRequest: 'set kick 5 percent',
            name: '01 Kick',
            otherName: '03 Snare',
            start: 4,
            end: 8,
        },
        {
            request: 'set kick two dB',
            digitRequest: 'set kick 2 dB',
            name: '01 Kick',
            otherName: '03 Snare',
            start: 4,
            end: 8,
        },
    ])('reads the cardinal with a unit in $request like its digit form', (fixture) => {
        const expected = [{ start: fixture.start, end: fixture.end, closeness: 'without-index' }];
        const siblings = [fixture.otherName];

        expect(findAgentReferenceNameSpans(fixture.digitRequest, fixture.name, 'exact', siblings)).toEqual(expected);
        expect(findAgentReferenceNameSpans(fixture.request, fixture.name, 'exact', siblings)).toEqual(expected);
    });

    it.each(LINE_ENDINGS)('reads a cardinal followed by a unit across $label as a position', ({ value }) => {
        for (const figure of ['two', '2']) {
            expect(
                findAgentReferenceNameSpans(`mute kick ${figure}${value}ms`, '01 Kick', 'exact', ['02 Kick'])
            ).toEqual([]);
        }
    });

    it.each(LINE_ENDINGS)(
        'reads an indirectly announced cardinal followed by a unit across $label as a position',
        ({ value }) => {
            for (const figure of ['two', '2']) {
                expect(
                    findAgentReferenceNameSpans(`mute kick track ${figure}${value}ms`, '01 Kick', 'exact', ['02 Kick'])
                ).toEqual([]);
            }
        }
    );

    it.each(['mute kick track two ms', 'mute kick track 2 ms'])(
        'reads the same-line indirect cardinal with a unit in %s as an unindexed name',
        (request) => {
            expect(findAgentReferenceNameSpans(request, '01 Kick', 'exact', ['02 Kick'])).toEqual([
                { start: 5, end: 9, closeness: 'without-index' },
            ]);
        }
    );

    it('refuses a different index beside the same name', () => {
        const request = 'mute 02 kick';

        expect(findAgentReferenceNameSpans(request, '01 Kick', 'exact', ['02 Kick'])).toEqual([]);
        expect(findAgentReferenceNameSpans(request, '02 Kick', 'exact', ['01 Kick'])).toEqual([
            { start: 5, end: 12, closeness: 'typed' },
        ]);
    });

    it.each(LINE_ENDINGS)('does not read a numbered marker across $label after a name', ({ value }) => {
        const request = `1. mute kick${value}2. solo snare`;
        const snareStart = 20 + value.length;

        expect(findAgentReferenceNameSpans(request, '01 Kick', 'exact', ['02 Snare'])).toEqual([
            { start: 8, end: 12, closeness: 'without-index' },
        ]);
        expect(findAgentReferenceNameSpans(request, '02 Snare', 'exact', ['01 Kick'])).toEqual([
            { start: snareStart, end: snareStart + 5, closeness: 'without-index' },
        ]);
    });

    it.each(LINE_ENDINGS)('does not read positions across $label before a name', ({ value }) => {
        const adjacentStart = 15 + value.length;
        expect(findAgentReferenceNameSpans(`1. mute kick${value}2. snare`, '02 Snare', 'exact', ['01 Kick'])).toEqual([
            { start: adjacentStart, end: adjacentStart + 5, closeness: 'without-index' },
        ]);

        const previousLineStart = 11 + value.length;
        expect(findAgentReferenceNameSpans(`mute kick 2${value}snare`, '02 Snare', 'exact', ['01 Kick'])).toEqual([
            { start: previousLineStart, end: previousLineStart + 5, closeness: 'without-index' },
        ]);
    });

    it.each(LINE_ENDINGS)('does not read a number sign across $label after a name', ({ value }) => {
        expect(
            findAgentReferenceNameSpans(`1. mute kick track${value}2. solo snare`, '01 Kick', 'exact', ['02 Snare'])
        ).toEqual([{ start: 8, end: 12, closeness: 'without-index' }]);
    });

    it.each(['mute kick two', 'mute kick second', 'mute kick 2', 'mute kick track 2'])(
        'still refuses a genuine position in %s',
        (request) => {
            expect(findAgentReferenceNameSpans(request, '01 Kick', 'exact', ['02 Kick'])).toEqual([]);
        }
    );
});
