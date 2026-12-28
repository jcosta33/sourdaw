import { describe, expect, it } from 'vitest';

import { MAX_TRACK_NOTES_LENGTH } from '#/utils/trackNotesLimits';

import { findJsonSchemaViolation, matchesJsonSchema } from '../matchesJsonSchema';

describe('matchesJsonSchema string length constraints', () => {
    const notesObjectSchema = {
        type: 'object',
        properties: {
            notes: { type: 'string', maxLength: MAX_TRACK_NOTES_LENGTH },
        },
        required: ['notes'],
    };

    it('counts astral characters as single code points for maxLength', () => {
        expect(matchesJsonSchema({ notes: '🎵'.repeat(1500) }, notesObjectSchema)).toBe(true);
        expect(matchesJsonSchema({ notes: '🎵'.repeat(MAX_TRACK_NOTES_LENGTH) }, notesObjectSchema)).toBe(true);
        expect(matchesJsonSchema({ notes: '🎵'.repeat(MAX_TRACK_NOTES_LENGTH + 1) }, notesObjectSchema)).toBe(false);
    });

    it('counts astral characters as single code points for minLength', () => {
        const schema = { type: 'string', minLength: 2 };
        expect(matchesJsonSchema('🎵', schema)).toBe(false);
        expect(matchesJsonSchema('🎵🎵', schema)).toBe(true);
    });

    it('reports no violation for astral notes within maxLength and locates violations past it', () => {
        expect(findJsonSchemaViolation({ notes: '🎵'.repeat(1500) }, notesObjectSchema)).toBeNull();
        expect(findJsonSchemaViolation({ notes: '🎵'.repeat(MAX_TRACK_NOTES_LENGTH + 1) }, notesObjectSchema)).toEqual({
            kind: 'invalid-value',
            path: ['notes'],
        });
    });
});
