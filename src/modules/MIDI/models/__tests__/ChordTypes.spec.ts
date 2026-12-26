import { describe, expect, it } from 'vitest';

import { CHORD_QUALITIES, MIN_CHORD_DURATION_BEATS } from '#/utils/chordVocabulary';

import { MIN_CHORD_DURATION_BEATS as OWNER_MIN_CHORD_DURATION_BEATS } from '../ChordEvent';
import { CHORD_TYPES } from '../ChordTypes';

describe('CHORD_TYPES', () => {
    it('holds exactly the qualities the agent vocabulary publishes', () => {
        expect(Object.keys(CHORD_TYPES).toSorted()).toEqual([...CHORD_QUALITIES].toSorted());
    });

    it('shares the shortest chord with the agent vocabulary', () => {
        expect(OWNER_MIN_CHORD_DURATION_BEATS).toBe(MIN_CHORD_DURATION_BEATS);
    });

    it('keeps major and minor triads as expected interval stacks', () => {
        expect(CHORD_TYPES.major).toEqual([0, 4, 7]);
        expect(CHORD_TYPES.minor).toEqual([0, 3, 7]);
    });
});
