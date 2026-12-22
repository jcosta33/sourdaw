import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
    gradientSurfaces,
    keyLightToken,
    litKeySurface,
    shortfalls,
    textColorToken,
} from '#/styles/testing/controlSurfaces';
import { THEMES, type Theme } from '#/styles/testing/themeTokens';

import { LatchButton } from '../LatchButton';

const KEY_VARIANTS = ['lit', 'solo', 'mute', 'record', 'play'] as const;

function labelColorToken(theme: Theme, button: HTMLElement): string {
    const label = button.querySelector('span');
    if (label === null) {
        throw new Error('LatchButton has no rendered text wrapper');
    }
    for (const className of label.classList) {
        const token = textColorToken(theme, className);
        if (token !== undefined) {
            return token;
        }
    }
    throw new Error(`LatchButton label has no colour class: ${label.className}`);
}

describe.each(THEMES)('LatchButton contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)('keeps the %s label at 4.5:1 or better on every surface of its key', (variant) => {
        render(
            <LatchButton active variant={variant}>
                {variant}
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: variant });
        expect(button).toHaveClass('daw-key-on');
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), litKeySurface(theme, keyLightToken(button))];

        expect(shortfalls(theme, labelColorToken(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it('keeps the label of a key at rest at 4.5:1 or better', () => {
        render(<LatchButton>Rest</LatchButton>);
        const button = screen.getByRole('button', { name: 'Rest' });
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), ...gradientSurfaces(theme, 'daw-key-hover')];

        expect(shortfalls(theme, labelColorToken(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it.each([false, true])('keeps the brass label at 4.5:1 or better (active=%s)', (active) => {
        render(
            <LatchButton variant="primary" active={active}>
                Play
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: 'Play' });
        const surfaces = [...gradientSurfaces(theme, 'daw-brass'), ...gradientSurfaces(theme, 'daw-brass-pressed')];

        expect(shortfalls(theme, labelColorToken(theme, button), surfaces, 4.5)).toEqual([]);
    });
});
