import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

function forced(selector: string): Map<string, string> {
    const declarations = stylesheetRules()
        .filter((rule) => rule.selector === selector && rule.conditional.join(' ').includes('forced-colors'))
        .flatMap((rule) => rule.declarations);
    return new Map(declarations.map(({ property, value }) => [property, value]));
}

describe('a Toaster pad under forced colours', () => {
    it('marks the chosen pad with a thicker edge, so it is told by shape as well as colour', () => {
        expect(forced('.toaster-pad').get('border')).toBe('1px solid ButtonBorder');
        expect(forced(".toaster-pad[aria-pressed='true']").get('border')).toBe('4px solid Highlight');
    });

    it('marks a struck pad with a dashed inner frame, which a muted pad does not have', () => {
        expect(forced('.toaster-pad[data-struck]::after').get('border')).toBe('2px dashed CanvasText');
    });
});
