import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { EmptyArrangeOverlay } from '../EmptyArrangeOverlay';

describe('EmptyArrangeOverlay', () => {
    it.each([/^Audio/, /^MIDI/])('keeps an edge on the %s card under forced colours', (name) => {
        render(<EmptyArrangeOverlay />);

        const card = screen.getByRole('button', { name });
        expect(card).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
        expect(card).not.toHaveClass('forced-colors:focus-visible:daw-forced-focus');
    });
});
