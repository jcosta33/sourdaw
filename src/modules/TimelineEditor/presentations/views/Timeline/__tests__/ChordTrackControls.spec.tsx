import { createRef, type ReactElement } from 'react';

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { ChordTrackControls } from '../chordTrack/ChordTrackControls';

const controls = (eventCount: number): ReactElement => (
    <TooltipProvider>
        <ChordTrackControls
            enabled={false}
            eventCount={eventCount}
            pending={false}
            showAddMenu={false}
            addRef={createRef<HTMLDivElement>()}
            onToggleEnabled={vi.fn()}
            onToggleAddMenu={vi.fn()}
            onQuickAdd={vi.fn()}
            onClear={vi.fn()}
        />
    </TooltipProvider>
);

describe('ChordTrackControls', () => {
    it('keeps the same child count and last-child size class with 0 and 1 chords', () => {
        const empty = render(controls(0)).container.firstElementChild!;
        const filled = render(controls(1)).container.firstElementChild!;

        expect(empty.children).toHaveLength(filled.children.length);
        expect(empty.lastElementChild).toHaveClass('size-4');
        expect(filled.lastElementChild).toHaveClass('size-4');
    });
});
