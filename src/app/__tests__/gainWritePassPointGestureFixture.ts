import { act, fireEvent, screen } from '@testing-library/react';
import { expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';

import { gainLane, setCursorBeat } from './gainWritePassCompFixture';

export class MeasuredResizeObserver implements ResizeObserver {
    constructor(private readonly receive: ResizeObserverCallback) {}

    observe(target: Element): void {
        const size = [{ inlineSize: 480, blockSize: 180 }];
        this.receive(
            [
                {
                    target,
                    contentRect: new DOMRect(0, 0, 480, 180),
                    borderBoxSize: size,
                    contentBoxSize: size,
                    devicePixelContentBoxSize: size,
                },
            ],
            this
        );
    }

    unobserve(): void {}
    disconnect(): void {}
}

export function gainPointCapture(pointId: string): SVGCircleElement {
    const row = screen.getByRole('group', { name: 'Gain automation lane' });
    const points = row.querySelectorAll('[data-auto-point]');
    const index = gainLane().points.findIndex((point) => point.id === pointId);
    expect(points).toHaveLength(gainLane().points.length);
    const capture = points[index]?.querySelector('circle');
    if (!capture) {
        throw new Error('Expected the identified Gain point capture circle.');
    }
    return capture;
}

export async function gestureGain(samples: Array<[number, number]>): Promise<void> {
    const fader = screen.getByRole('slider', { name: 'Gain Comp gain' });
    const cap = fader.querySelector('[data-role="fader-cap"]');
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track');
    const lastSample = samples.at(-1);
    if (!cap || !track || !lastSample) {
        throw new Error('Expected the real Gain fader and its complete gesture samples.');
    }
    const startPosition = faderValueToPosition(track.gain, 0, FADER_MAX_GAIN, 'gain');
    await act(async () => {
        fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
        for (const [beat, value] of samples) {
            setCursorBeat(beat);
            const position = faderValueToPosition(value, 0, FADER_MAX_GAIN, 'gain');
            fireEvent.pointerMove(fader, { pointerId: 1, clientY: 50 + (startPosition - position) * 100 });
        }
        fireEvent.pointerUp(fader, { button: 0, pointerId: 1 });
    });
    await vi.waitFor(() =>
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            action: { type: 'setTrackGain', payload: { gain: expect.closeTo(lastSample[1], 8) } },
        })
    );
}
