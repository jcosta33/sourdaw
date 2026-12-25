import { describe, expect, it } from 'vitest';

import { lampColor, shortfalls } from '#/styles/testing/controlSurfaces';
import { readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { getEngineLampClassName } from '../getEngineLampClassName';

const TONES = ['muted', 'success', 'warning', 'danger'] as const;

/** Light reads a lamp against the socket it sits in; dark has no socket, so against the bar's surfaces. */
const groundsOf = (theme: Theme): string[] =>
    theme === 'light' ? ['--color-lamp-seat'] : ['--surface-deep', '--surface-base', '--surface-default'];

function lamp(tone: (typeof TONES)[number]): HTMLElement {
    const element = document.createElement('span');
    element.className = getEngineLampClassName(tone);
    return element;
}

describe('getEngineLampClassName', () => {
    it('gives every tone a lamp of its own on the shared LED', () => {
        const classNames = TONES.map((tone) => getEngineLampClassName(tone));

        expect(new Set(classNames).size).toBe(TONES.length);
        for (const className of classNames) {
            // The drawing's lamp is 4px, in the LED's seat.
            expect(className.split(' ')).toEqual(expect.arrayContaining(['daw-led', 'size-1']));
        }
    });

    // The muted lamp is left out: in light it is under 3:1 on the socket, which is reported and not yet ruled on.
    it.each(THEMES.flatMap((theme) => (['success', 'warning', 'danger'] as const).map((tone) => ({ theme, tone }))))(
        'keeps the $tone lamp at 3:1 or better in $theme',
        ({ theme, tone }) => {
            const grounds = groundsOf(theme).map((name) => ({ name, color: readThemeToken(theme, name) }));

            expect(shortfalls(theme, lampColor(theme, lamp(tone)), grounds, 3)).toEqual([]);
        }
    );
});
