import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { DawSegmentBar } from '../DawSegmentBar';

const forcedRules = stylesheetRules().filter((rule) => rule.conditional.includes('@media (forced-colors: active)'));

/** What forced colours set on the bar, or on the pseudo element that draws one set of its segments. */
function forcedPaint(part: '' | '::before' | '::after'): Record<string, string> {
    const rules = forcedRules.filter((rule) => rule.selector.endsWith(`.daw-segment-bar${part}`));
    const declarations = rules.flatMap((rule) => rule.declarations);
    return Object.fromEntries(declarations.map(({ property, value }) => [property, value]));
}

describe('DawSegmentBar', () => {
    it('is hidden from assistive technology and claims no progress value', () => {
        render(<DawSegmentBar />);

        const bar = screen.getByTestId('segment-bar');
        expect(bar).toHaveAttribute('aria-hidden', 'true');
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });

    it('keeps its ground and its lit and unlit segments painted under forced colours', () => {
        render(<DawSegmentBar />);

        expect(screen.getByTestId('segment-bar')).toHaveClass('daw-segment-bar');
        expect(forcedPaint('')).toMatchObject({ 'forced-color-adjust': 'none', 'background-color': 'Canvas' });
        expect(forcedPaint('::before').background).toContain('GrayText');
        expect(forcedPaint('::after').background).toContain('CanvasText');
    });
});
