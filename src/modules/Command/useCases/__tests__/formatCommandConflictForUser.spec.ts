import { describe, expect, it } from 'vitest';

import { formatCommandConflictForUser } from '../formatCommandConflictForUser';

describe('formatCommandConflictForUser', () => {
    it('returns plain refusal detail without the internal prefix or action name', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: detectTransients: This clip is too long for transient detection.'
            )
        ).toBe('This clip is too long for transient detection.');
    });

    it('returns cancelled reason verbatim', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: detectTransients: Transient detection was cancelled or its source changed'
            )
        ).toBe('Transient detection was cancelled or its source changed');
    });

    it('humanizes bare conflicts using ACTION_LABELS or camelCase fallback', () => {
        expect(formatCommandConflictForUser('Action conflicts with current project state: setTrackPan')).toBe(
            'Set pan conflicts with the current project state.'
        );
        expect(formatCommandConflictForUser('Action conflicts with current project state: detectTransients')).toBe(
            'Detect transients conflicts with the current project state.'
        );
    });

    it('replaces kebab-case machine codes with a plain-word conflict sentence', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: extractGroove: source-revision-mismatch'
            )
        ).toBe('Extract groove conflicts with the current project state.');
    });

    it('replaces whitespace-only reasons with a plain-word conflict sentence', () => {
        expect(formatCommandConflictForUser('Action conflicts with current project state: detectTransients:    ')).toBe(
            'Detect transients conflicts with the current project state.'
        );
    });

    it('preserves compensation-failure suffixes on bare conflicts', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: detectTransients; runtime compensation failed: could not restore'
            )
        ).toBe(
            'Detect transients conflicts with the current project state; runtime compensation failed: could not restore'
        );
    });

    it('sanitizes machine-code and whitespace-only details before a trailing abort suffix', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: extractGroove: source-revision-mismatch; runtime compensation failed: could not restore'
            )
        ).toBe(
            'Extract groove conflicts with the current project state; runtime compensation failed: could not restore'
        );
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: detectTransients:    ; runtime compensation failed: could not restore'
            )
        ).toBe(
            'Detect transients conflicts with the current project state; runtime compensation failed: could not restore'
        );
    });

    it('keeps plain refusal detail when followed by an abort suffix', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: detectTransients: Clip is locked.; abort rollback failed: rollback boom'
            )
        ).toBe('Clip is locked.; abort rollback failed: rollback boom');
    });

    it('humanizes action identifiers inside compensation-failure suffixes', () => {
        expect(
            formatCommandConflictForUser(
                'Action conflicts with current project state: setSnapValue; runtime compensation failed: Runtime compensation did not apply for setEditingTool'
            )
        ).toBe(
            'Set snap value conflicts with the current project state; runtime compensation failed: Runtime compensation did not apply for Set tool'
        );
    });

    it('does not read prototype keys from ACTION_LABELS', () => {
        expect(formatCommandConflictForUser('Action conflicts with current project state: constructor')).toBe(
            'Constructor conflicts with the current project state.'
        );
    });

    it('passes non-conflict strings through unchanged', () => {
        expect(formatCommandConflictForUser('precondition failed')).toBe('precondition failed');
    });
});
