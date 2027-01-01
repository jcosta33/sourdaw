import { type ComponentProps, type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AutomationLane as ControlledAutomationLane } from '../AutomationLane';

/** The lane's choice is held by the clip editor around it. */
function AutomationLane(
    props: Omit<ComponentProps<typeof ControlledAutomationLane>, 'selectedLane' | 'onSelectedLaneChange'>
): ReactElement {
    const [lane, setLane] = useState('velocity');
    return <ControlledAutomationLane {...props} selectedLane={lane} onSelectedLaneChange={setLane} />;
}

vi.mock('../../AutomationLane/VelocityLane', () => ({
    VelocityLane: () => <div data-testid="velocity-lane">Velocity Lane</div>,
}));

/** jsdom lays nothing out, so the scroll offset is a plain property the test writes. */
const renderLanes = () => {
    const scrollRef = { current: null as HTMLDivElement | null };
    const view = render(
        <AutomationLane
            clipId="clip-1"
            trackId="track-1"
            selectedNoteIds={new Set()}
            beatWidth={40}
            contentWidth={1600}
            scrollRef={scrollRef}
        />
    );
    const scroller = scrollRef.current!;
    Object.defineProperty(scroller, 'scrollLeft', { value: 0, writable: true, configurable: true });
    return { view, scroller };
};

const chooseLane = (lane: string): void => {
    fireEvent.change(screen.getByLabelText('Automation lane type'), { target: { value: lane } });
};

const scrollTo = (scroller: HTMLElement, left: number): void => {
    scroller.scrollLeft = left;
    fireEvent.scroll(scroller);
};

const readClip = (scroller: HTMLElement): string => scroller.style.getPropertyValue('clip-path');

describe('the lead-in of a point lane', () => {
    it('gives up one pixel for each pixel scrolled, up to the whole lead', () => {
        const { scroller } = renderLanes();
        chooseLane('cc1');
        const clips = [readClip(scroller)];

        for (const left of [3, 5, 400, 0]) {
            scrollTo(scroller, left);
            clips.push(readClip(scroller));
        }

        // The style declaration serializes the value: no inset at all reads back as one zero.
        expect(clips).toEqual([
            'inset(0px)',
            'inset(0px 0px 0px 3px)',
            'inset(0px 0px 0px 5px)',
            'inset(0px 0px 0px 5px)',
            'inset(0px)',
        ]);
    });

    it('is already clipped when the lane opens on a scrolled scroller', () => {
        const { scroller } = renderLanes();
        scroller.scrollLeft = 400;

        chooseLane('cc1');

        expect(readClip(scroller)).toBe('inset(0px 0px 0px 5px)');
    });

    it('leaves no clip behind for the velocity lane', () => {
        const { scroller } = renderLanes();
        scroller.scrollLeft = 400;
        chooseLane('cc1');
        expect(readClip(scroller)).toBe('inset(0px 0px 0px 5px)');

        chooseLane('velocity');

        expect(readClip(scroller)).toBe('');
    });
});
