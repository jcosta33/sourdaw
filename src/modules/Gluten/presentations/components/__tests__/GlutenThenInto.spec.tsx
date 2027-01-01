import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { GlutenThenInto } from '../GlutenThenInto';

describe('the second stage in forced colours', () => {
    // jsdom draws nothing, so this holds the classes that draw the edge.
    it('gives the menu and the amount field the shared edge', () => {
        render(
            <GlutenThenInto
                patch={{ ...DEFAULT_PATCH, topology: 'vca', blendTopology: 'fet', blendAmount: 0.5 }}
                onChoose={vi.fn()}
                onAmountChange={vi.fn()}
                onAmountPreview={vi.fn()}
                onAmountPreviewCancel={vi.fn()}
                savedStage="2:0.5"
            />
        );
        const edge = FORCED_EDGE_CLASS_NAME.split(' ');

        expect(screen.getByRole('combobox', { name: 'Then into' })).toHaveClass(...edge);
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveClass(...edge);
    });
});
