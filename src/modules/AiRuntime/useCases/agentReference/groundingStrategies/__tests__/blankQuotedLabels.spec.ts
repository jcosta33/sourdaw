import { describe, expect, it } from 'vitest';

import { blankQuotedLabels } from '../blankQuotedLabels';

describe('blankQuotedLabels', () => {
    it('leaves apostrophes inside words unblanked', () => {
        const text = "Dad's Back to Mom's Front to Hook";

        expect(blankQuotedLabels(text)).toBe(text);
    });

    it.each([
        ['double quotes', 'rename "Back to Front" to Hook', 'rename                 to Hook'],
        ['single quotes', "rename 'Back to Front' to Hook", 'rename                 to Hook'],
        ['curly double quotes', 'rename “Back to Front” to Hook', 'rename                 to Hook'],
        ['curly single quotes', 'rename ‘Back to Front’ to Hook', 'rename                 to Hook'],
    ])('blanks %s to equal length', (_label, text, expected) => {
        const blanked = blankQuotedLabels(text);

        expect(blanked).toBe(expected);
        expect(blanked.length).toBe(text.length);
    });

    it('blanks quoted labels while keeping neighboring apostrophe words intact', () => {
        const text = `rename "Dad's Back to Mom's Front" after Joe's take`;

        expect(blankQuotedLabels(text)).toBe(`rename                             after Joe's take`);
    });
});
