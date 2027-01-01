import { describe, it, expect } from 'vitest';

import { parseStylesheet, selectorDeclaring, selectorDeclaringIn, stylesheetRules } from '../mainStylesheetRules';
import { readStylesheet } from '../readStylesheet';

const DRAG_RULE = '.desktop-titlebar-region { app-region: drag; }';
const mainStylesheet = readStylesheet('src/styles/main.css');
const tokensStylesheet = readStylesheet('src/styles/tokens.css');

function utilityBody(name: string): string {
    const utility = new RegExp(`@utility ${name} \\{([^{}]*)\\}`, 'u').exec(mainStylesheet)?.[1];
    if (utility === undefined) {
        throw new Error(`main.css has no ${name} utility`);
    }
    return utility;
}

describe('mainStylesheetRules', () => {
    it('draws floating surfaces as the panel metal sheet with a black surround, not a lighter sheen', () => {
        const floatingSurface = utilityBody('daw-floating-surface');

        expect(floatingSurface).toContain(
            'linear-gradient(180deg, var(--surface-plate-top), var(--surface-base)), var(--surface-base)'
        );
        // The metal gradient stops at the padding edge. The solid sheet colour, the last layer, is clipped to the
        // border box, so it lies under the see-through hairline and nothing behind the sheet shows through it.
        expect(floatingSurface).toContain('background-clip: padding-box, border-box');
        expect(floatingSurface).not.toMatch(/inset 0 0 0 1px/u);
        expect(floatingSurface).toContain('border: 1px solid var(--sheet-edge, var(--color-edge-menu))');
        expect(floatingSurface).toContain('border-top-color: var(--sheet-edge, var(--color-edge-menu))');
        expect(floatingSurface).toContain('box-shadow: var(--sheet-shadow, var(--shadow-sheet-menu))');
        expect(floatingSurface).not.toContain('shadow-plate-edge');
        expect(floatingSurface).not.toContain('rgba(255, 249, 242');
    });

    it('lets menus draw no edge in light mode, while dialogs and dark menus keep the sheet edge', () => {
        // Light menus are edged by their shadow ring alone; the sheet edge still applies to dialogs and tooltips.
        expect(tokensStylesheet).toMatch(/--color-edge-menu: var\(--color-edge-sheet\);/u);
        expect(tokensStylesheet).toMatch(/--color-edge-menu: transparent;/u);
        expect(tokensStylesheet).toContain('--shadow-sheet-menu: 0 0 0 1px #000, 0 3px 0 #000;');
        expect(tokensStylesheet).toContain(
            '--shadow-sheet-menu: 0 0 0 1px rgb(70 55 40 / 0.34), 0 3px 0 rgb(70 55 40 / 0.3);'
        );
    });

    it('registers --pad as an inherited colour with a grey initial value', () => {
        const registration = /@property --pad \{([^{}]*)\}/u.exec(mainStylesheet)?.[1];

        expect(registration).toContain("syntax: '<color>';");
        expect(registration).toContain('inherits: true;');
        expect(registration).toContain('initial-value: #808080;');
    });

    it('draws the select chevron as a thin token line, and gives forced colours back the browser arrow', () => {
        const chevron = /@utility daw-select-chevron \{([\s\S]*?)\n\}/u.exec(mainStylesheet)?.[1] ?? '';

        // No `!important`: a caller's surface is no longer put on a select, so nothing has to beat the arrow.
        expect(chevron).toContain('appearance: none');
        expect(chevron).toMatch(/linear-gradient\(\s*45deg,\s*transparent calc\(/u);
        expect(chevron).toMatch(/linear-gradient\(\s*-45deg,\s*transparent calc\(/u);
        expect(chevron).toContain('var(--color-choice-idle)');
        // Each half is a band, clear on both sides; a clear-to-colour hard stop would fill a solid triangle.
        expect(chevron.match(/transparent calc\(/gu)).toHaveLength(4);
        expect(chevron).not.toContain('transparent 50%');
        expect(chevron).toContain('background-size: 3px 4px;');
        expect(chevron).not.toContain('!important');
        // The select's own fill is a background-color, which the arrow must leave alone.
        expect(chevron).not.toMatch(/^\s*background:/mu);
        expect(chevron).toContain('background-image: none;');
        // The lane's arrow offset is the one custom property both sizes set.
        expect(chevron).toContain('var(--select-chevron-inset, 10px)');
        expect(chevron).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/iu);
        expect(chevron).toContain('@media (forced-colors: active) {');
        expect(chevron).toContain('appearance: auto;');
    });

    it('uses theme colors and restores native scrollbars in forced colors', () => {
        const rules = stylesheetRules();
        expect(rules).toContainEqual(
            expect.objectContaining({
                selector: '*',
                conditional: [],
                declarations: expect.arrayContaining([
                    { property: 'scrollbar-width', value: 'thin' },
                    { property: 'scrollbar-color', value: 'var(--color-scrollbar-thumb) transparent' },
                ]),
            })
        );
        expect(rules).toContainEqual(
            expect.objectContaining({
                selector: '*',
                conditional: ['@media (prefers-contrast: more)'],
                declarations: expect.arrayContaining([
                    { property: 'scrollbar-color', value: 'var(--color-foreground) var(--color-background)' },
                ]),
            })
        );
        expect(rules).toContainEqual(
            expect.objectContaining({
                selector: '*',
                conditional: ['@media (forced-colors: active)'],
                declarations: expect.arrayContaining([
                    { property: 'scrollbar-color', value: 'auto' },
                    { property: 'scrollbar-width', value: 'auto' },
                ]),
            })
        );
    });

    it('reads the universal selector as itself rather than losing it', () => {
        // `main.css` resets every element twice over — the base layer and the
        // Firefox scrollbar rule. A parser that treats `*` as punctuation drops
        // both selectors and hands back a rule nothing can be matched against.
        expect(stylesheetRules().map((rule) => rule.selector)).toContain('*');
    });

    it('resolves a declaration on a universal rule to a selector the DOM accepts', () => {
        const selector = selectorDeclaring('scrollbar-width', 'thin');

        expect(selector).toBe('*');
        // The empty string a lost selector would produce is not a valid
        // selector, and every caller here spends its answer on the DOM.
        expect(document.body.matches(selector)).toBe(true);
    });

    it('refuses a property its own vendor-prefixed spelling carries', () => {
        expect(() => selectorDeclaring('-region', 'drag')).toThrow('carries no rule declaring');
    });

    it('records the query a rule sits behind rather than reading it as top level', () => {
        const gated = parseStylesheet(`@media (display-mode: window-controls-overlay) { ${DRAG_RULE} }`);
        const ungated = parseStylesheet(DRAG_RULE);

        // Both stylesheets carry the same rule text. Only one of them applies.
        expect(gated.map((rule) => rule.selector)).toEqual(ungated.map((rule) => rule.selector));
        expect(gated[0]?.conditional).toEqual(['@media (display-mode: window-controls-overlay)']);
        expect(ungated[0]?.conditional).toEqual([]);
    });

    it('refuses a rule that only applies while a query holds', () => {
        const gated = parseStylesheet(`@supports (app-region: drag) { ${DRAG_RULE} }`);

        expect(() => selectorDeclaringIn(gated, 'app-region', 'drag')).toThrow('applies only sometimes');
        expect(selectorDeclaringIn(parseStylesheet(DRAG_RULE), 'app-region', 'drag')).toBe('.desktop-titlebar-region');
    });

    it('treats a cascade layer as context rather than as a condition', () => {
        // `@layer` orders the cascade; its rules apply. Refusing them would put
        // every base-layer rule out of reach for no reason.
        const layered = parseStylesheet(`@layer base { ${DRAG_RULE} }`);

        expect(layered[0]?.conditional).toEqual([]);
        expect(selectorDeclaringIn(layered, 'app-region', 'drag')).toBe('.desktop-titlebar-region');
    });

    it('refuses a nested rule rather than reporting it without its ancestor', () => {
        // Reported bare, `:is(button)` answers `closest` for any button on the
        // page — the assertion it feeds means "inside the titlebar row".
        const nested = '.desktop-titlebar-region { :is(button) { app-region: no-drag; } }';

        expect(() => parseStylesheet(nested)).toThrow('which this scanner does not read');
    });

    it('refuses a rule under an at-rule it cannot classify', () => {
        // `@scope` narrows where the rule applies and `@starting-style` narrows
        // when. Reading either as unconditional is the failure this guards.
        expect(() => parseStylesheet(`@scope (.titlebar) { ${DRAG_RULE} }`)).toThrow(
            'which this scanner does not read'
        );
        expect(() => parseStylesheet(`@starting-style { ${DRAG_RULE} }`)).toThrow('which this scanner does not read');
    });

    it('reads an animation step as a moment rather than as a rule', () => {
        const animated = parseStylesheet(
            `@keyframes slide { from { margin-left: env(titlebar-area-x, 0px); } 50% { margin-left: 0; } } ${DRAG_RULE}`
        );

        // A step is neither a selector nor a second declaration of the property.
        expect(animated.map((rule) => rule.selector)).toEqual(['.desktop-titlebar-region']);
    });

    it('reads a value the same whether or not it claims importance', () => {
        const important = parseStylesheet('.desktop-titlebar-region { app-region: drag !important; }');

        // `!important` decides which rule wins, not what the rule sets.
        expect(selectorDeclaringIn(important, 'app-region', 'drag')).toBe('.desktop-titlebar-region');
    });

    it('reads past an escaped quote instead of running off the end of the file', () => {
        const escaped = `.quoted::before { content: "\\""; } ${DRAG_RULE}`;

        // An unterminated string swallows every rule after it, and a scan that
        // ends mid-block must say so rather than return what it managed to read.
        expect(parseStylesheet(escaped).map((rule) => rule.selector)).toEqual([
            '.quoted::before',
            '.desktop-titlebar-region',
        ]);
        expect(() => parseStylesheet('.desktop-titlebar-region { app-region: drag;')).toThrow('unclosed block');
    });

    it('keeps dense metadata legible and defines semantic type roles in @theme', () => {
        expect(tokensStylesheet).toContain('--text-nano: 0.6875rem;');
        expect(tokensStylesheet).toContain('--text-micro: 0.6875rem;');
        expect(tokensStylesheet).toContain('--text-caption: 0.6875rem;');
        expect(tokensStylesheet).toContain('--text-dense: 0.75rem;');
        expect(tokensStylesheet).toContain('--text-compact: 0.75rem;');
        expect(tokensStylesheet).toContain('--text-metadata: 0.6875rem;');
        expect(tokensStylesheet).toContain('--text-label: 0.75rem;');
        expect(tokensStylesheet).toContain('--text-value: 0.75rem;');
        expect(tokensStylesheet).toContain('--text-body: 0.75rem;');
    });
});
