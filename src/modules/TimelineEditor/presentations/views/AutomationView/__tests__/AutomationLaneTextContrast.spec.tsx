import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { automationGrounds, everyTrackColor } from '#/helpers/__tests__/trackMarkColors';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { AutomationLaneControls } from '../AutomationLaneControls';
import { buildLineColor } from '../automationLaneRow/buildLineColor';
import { AutomationObjectRegion } from '../AutomationObjectRegion';

/** The ink classes a text on the lane may take, each with the token it reads. */
const INK_TOKENS = new Map([
    ['text-foreground', '--color-foreground'],
    ['fill-[var(--color-text-primary)]', '--color-text-primary'],
    ['text-[var(--color-text-primary)]', '--color-text-primary'],
]);

function inkTokenOf(element: Element): string {
    const token = Array.from(element.classList, (name) => INK_TOKENS.get(name)).find(
        (candidate) => candidate !== undefined
    );
    if (token === undefined) {
        throw new Error(`No ink measured here colours ${Array.from(element.classList).join(' ')}`);
    }
    return token;
}

/** The colours whose curve fill, alone or under an object, takes the ink below 4.5:1. */
function faintOver(theme: Theme, token: string): string[] {
    const ink = readThemeToken(theme, token);
    return everyTrackColor().filter((color) => {
        const { fill, object } = automationGrounds(theme, buildLineColor(color));
        return Math.min(contrastRatio(ink, fill), contrastRatio(ink, object)) < 4.5;
    });
}

describe.each(THEMES)('%s automation lane text without a ground of its own', (theme) => {
    it('keeps the selection count readable over any curve', () => {
        render(
            <TooltipProvider>
                <AutomationLaneControls
                    isVisible={true}
                    selectedCount={2}
                    onZoomToUsedRange={vi.fn()}
                    onToggleVisibility={vi.fn()}
                    onClose={vi.fn()}
                />
            </TooltipProvider>
        );

        expect(faintOver(theme, inkTokenOf(screen.getByText('2 sel')))).toEqual([]);
    });

    it('keeps an object name and its link icon readable over any curve', () => {
        const object = {
            id: 'object-1',
            laneId: 'lane-1',
            startBeat: 0,
            endBeat: 4,
            name: 'Riser',
            points: [],
            poolId: 'pool-1',
        };
        render(
            <svg>
                <AutomationObjectRegion object={object} x={0} width={80} lineColor={buildLineColor('#000000')} />
            </svg>
        );

        expect(faintOver(theme, inkTokenOf(screen.getByText('Riser')))).toEqual([]);
        expect(faintOver(theme, inkTokenOf(screen.getByRole('img', { name: 'Linked object' })))).toEqual([]);
    });
});
