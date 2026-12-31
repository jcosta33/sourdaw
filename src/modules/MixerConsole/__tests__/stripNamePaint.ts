import { textColor } from '#/styles/testing/controlSurfaces';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';

const SIZE_CLASS = /^(?:text-(?:xs|sm|base|lg|\[[\d.]+(?:px|rem|em)\])|leading-.+)$/u;

/** The colour the stylesheet's own rules give this element, the later of the matching rules winning. */
function ruleColor(theme: Theme, element: Element): string | undefined {
    let value: string | undefined;
    for (const rule of stylesheetRules()) {
        const declared = rule.declarations.find(({ property }) => property === 'color');
        const applies = rule.conditional.length === 0 && !rule.selector.includes('::');
        if (declared && applies && element.matches(rule.selector)) {
            value = declared.value;
        }
    }
    if (value === undefined) {
        return undefined;
    }
    const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    if (token === undefined) {
        throw new Error(`Cannot tell what ${value} paints`);
    }
    return readThemeToken(theme, token);
}

function classColor(theme: Theme, element: Element): string | undefined {
    const paints = Array.from(element.classList, (className) => textColor(theme, className, element));
    return paints.find((paint) => paint !== undefined)?.color;
}

function inheritedColor(theme: Theme, name: Element): string {
    let element: Element | null = name;
    while (element !== null) {
        const color = classColor(theme, element) ?? ruleColor(theme, element);
        if (color !== undefined) {
            return color;
        }
        element = element.parentElement;
    }
    throw new Error('Nothing colours the strip name');
}

/** The colour a strip name is painted in one theme: its own, else the nearest one it inherits. */
export function stripNameColor(theme: Theme, name: Element): string {
    document.documentElement.classList.toggle('light', theme === 'light');
    try {
        return inheritedColor(theme, name);
    } finally {
        document.documentElement.classList.remove('light');
    }
}

/** The size and line height classes the name carries. */
export function stripNameSize(name: Element): string[] {
    return Array.from(name.classList).filter((className) => SIZE_CLASS.test(className));
}
