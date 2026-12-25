import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { TimelineHScrollbar } from '../TimelineHScrollbar';

describe('TimelineHScrollbar', () => {
    it('gives its thumb the shared focus outline, at full strength', () => {
        render(
            <TimelineHScrollbar
                controlsId="canvas"
                scrollX={0}
                pixelsPerBeat={20}
                tracks={[{ clips: [{ endBeat: 512 }] }]}
                viewportWidth={400}
            />
        );

        const thumb = screen.getByRole('scrollbar', { name: 'Scroll timeline horizontally' });

        expect(thumb).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-border-focus');
        expect(thumb.className).not.toContain('ring-border-focus/');
    });
});
