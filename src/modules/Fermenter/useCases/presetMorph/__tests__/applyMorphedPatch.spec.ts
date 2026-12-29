import { describe, it, expect } from 'vitest';

import { applyMorphedPatch } from '../applyMorphedPatch';

describe('applyMorphedPatch (unit surface)', () => {
    it('exports a callable applyMorphedPatch function', () => {
        expect(typeof applyMorphedPatch).toBe('function');
    });
});
