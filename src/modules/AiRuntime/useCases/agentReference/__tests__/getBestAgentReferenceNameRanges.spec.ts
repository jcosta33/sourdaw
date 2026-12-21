import { describe, expect, it } from 'vitest';

import { getBestAgentReferenceNameRanges } from '../getBestAgentReferenceNameRanges';

const BASS = { id: 'track-bass', name: 'Bass' };
const DRUMS = { id: 'track-drums', name: 'Drums' };
const BASS_DRUMS = { id: 'track-bass-drums', name: 'Bass Drums' };

describe('getBestAgentReferenceNameRanges', () => {
    it('states Drums for "mute the drum" when number forms are allowed', () => {
        expect(getBestAgentReferenceNameRanges('mute the drum', [DRUMS], 'with-number-forms')).toEqual([
            { id: DRUMS.id, start: 9, end: 13 },
        ]);
    });

    it('states nothing for "mute the drum" when only exact forms are allowed', () => {
        expect(getBestAgentReferenceNameRanges('mute the drum', [DRUMS], 'exact')).toEqual([]);
    });

    it('reads each name against its siblings, so "Bass & Drums" states Bass and Drums but no Bass Drums', () => {
        expect(
            getBestAgentReferenceNameRanges('mute Bass & Drums', [BASS, DRUMS, BASS_DRUMS], 'with-number-forms')
        ).toEqual([
            { id: BASS.id, start: 5, end: 9 },
            { id: DRUMS.id, start: 12, end: 17 },
        ]);
    });
});
