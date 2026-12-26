/**
 * Level meter colours come from theme tokens through CSS, so a theme switch reaches
 * the meter without any script. Each theme has to give those tokens its own values.
 */
import { describe, expect, it } from 'vitest';

import { readThemeToken } from '#/styles/testing/themeTokens';

describe('LevelMeter theme', () => {
    it.each(['--color-meter-safe', '--color-meter-hot', '--color-meter-clip', '--color-meter-unlit'])(
        'gives %s its own value in each theme',
        (token) => {
            expect(readThemeToken('light', token)).not.toBe(readThemeToken('dark', token));
        }
    );
});
