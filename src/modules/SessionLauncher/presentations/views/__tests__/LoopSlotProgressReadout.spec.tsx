import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loopSlotAudio } from '../../../useCases/loopStation/loopSlotAudio';
import { LoopSlotProgressReadout } from '../LoopSlotProgressReadout';

import type { LoopSlot } from '../../../stores/loopStationStore';

const audio = vi.hoisted(() => ({ getAudioContext: vi.fn(), getCachedAudioBuffer: vi.fn() }));
const playhead = vi.hoisted(() => ({ current: 10 }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getAudioContext: audio.getAudioContext,
    getCachedAudioBuffer: audio.getCachedAudioBuffer,
}));
vi.mock('#/modules/Transport/stores', () => ({ playheadPositionRef: playhead }));

const context = { currentTime: 0, sampleRate: 48000, state: 'running' };
const hold = { retain: vi.fn(), release: vi.fn() };
const slot: LoopSlot = {
    id: 'slot',
    trackId: 'track',
    row: 0,
    column: 0,
    state: 'playing',
    lengthBeats: 4,
    layers: [],
    loopCount: 0,
    volume: 1,
    quantize: false,
    fadeBeats: 0,
};
function play(startFrame: number) {
    loopSlotAudio.set(slot.id, {
        kind: 'loop',
        bufferId: 'pcm',
        cacheHold: hold,
        playing: {
            startFrame,
            sampleRate: 48000,
            ready: Promise.resolve(),
            isSounding: vi.fn(() => true),
            prepareBufferReplacement: vi.fn(() => ({ commit: vi.fn(), cancel: vi.fn() })),
            replaceBuffer: vi.fn(),
            openOverdubPreview: vi.fn(() => ({
                prepare: vi.fn().mockResolvedValue(undefined),
                finish: vi.fn<() => number | undefined>(),
                dispose: vi.fn(),
            })),
            stop: vi.fn(),
        },
    });
}

describe('LoopSlotProgressReadout', () => {
    let callback: FrameRequestCallback;
    beforeEach(() => {
        context.currentTime = 0;
        audio.getAudioContext.mockReturnValue(context);
        audio.getCachedAudioBuffer.mockReturnValue({ length: 48000, sampleRate: 48000 });
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((next) => {
            callback = next;
            return 1;
        });
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    });
    afterEach(() => {
        loopSlotAudio.clear();
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });
    function tick(frame: number) {
        context.currentTime = frame / 48000;
        act(() => callback(0));
    }

    it('renders the owning voice position and completed passes independently of transport, then resets on replay', () => {
        play(12000);
        context.currentTime = 12000 / 48000;
        const view = render(<LoopSlotProgressReadout slot={slot} numerator={4} discretePlayheadPosition={10} />);
        const progress = screen.getByTestId('loop-slot-progress');
        // Position, the count drawn for sight, and the same count in words for a screen reader.
        const parts = () => Array.from(progress.children, (part) => part.textContent);
        expect(parts()).toEqual(['1.1', '×0', '0 passes']);
        tick(36000);
        expect(parts()).toEqual(['1.3', '×0', '0 passes']);
        tick(60000);
        expect(parts()).toEqual(['1.1', '×1', '1 pass']);
        tick(108000);
        expect(parts()).toEqual(['1.1', '×2', '2 passes']);
        expect(screen.getByText('×2')).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByText('2 passes')).not.toHaveAttribute('aria-hidden');
        const stopped = { ...slot, state: 'stopped' as const };
        loopSlotAudio.delete(slot.id);
        view.rerender(<LoopSlotProgressReadout slot={stopped} numerator={4} discretePlayheadPosition={10} />);
        expect(parts()).toEqual(['1.3']);
        play(120000);
        context.currentTime = 120000 / 48000;
        view.rerender(<LoopSlotProgressReadout slot={slot} numerator={4} discretePlayheadPosition={10} />);
        expect(parts()).toEqual(['1.1', '×0', '0 passes']);
    });
});
