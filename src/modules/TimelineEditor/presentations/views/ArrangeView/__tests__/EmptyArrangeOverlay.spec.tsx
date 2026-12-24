import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';

import { EmptyArrangeOverlay } from '../EmptyArrangeOverlay';

describe('EmptyArrangeOverlay', () => {
    it.each([/^Audio/, /^MIDI/])('keeps an edge on the %s card under forced colours', (name) => {
        render(<EmptyArrangeOverlay />);

        expect(screen.getByRole('button', { name })).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
    });
});
