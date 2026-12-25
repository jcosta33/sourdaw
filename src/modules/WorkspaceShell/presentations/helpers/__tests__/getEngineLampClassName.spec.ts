import { describe, expect, it } from 'vitest';

import { getEngineLampClassName } from '../getEngineLampClassName';

describe('getEngineLampClassName', () => {
    it.each([
        ['muted', '[--lamp:var(--color-text-tertiary)]'],
        ['success', '[--lamp:var(--color-lamp-play)]'],
        ['warning', '[--lamp:var(--color-state-warning)]'],
        ['danger', '[--lamp:var(--color-state-danger)]'],
    ] as const)('lights a %s lamp from its token', (tone, lampToken) => {
        const classNames = getEngineLampClassName(tone).split(' ');

        expect(classNames).toContain('daw-led');
        expect(classNames.filter((name) => name.startsWith('[--lamp:'))).toEqual([lampToken]);
    });
});
