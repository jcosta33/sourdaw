import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import {
    getAudioContext,
    getMasterPeakLevel,
    initializeAudioEngine,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';

import { MixerLevelReadout } from '../MixerLevelReadout';

const hardware = await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    const context = createMockAudioContext();
    const meters: ReturnType<typeof createMockAudioNode<'audio-worklet'>>[] = [];
    vi.stubGlobal(
        'AudioContext',
        vi.fn(function () {
            return context;
        })
    );
    vi.stubGlobal(
        'AudioWorkletNode',
        vi.fn(function (_context: BaseAudioContext, name: string) {
            const node = createMockAudioNode('audio-worklet');
            if (name === 'metering-processor') {
                meters.push(node);
            }
            return node;
        })
    );
    return { context, createMockAudioNode, meters };
});

const scheduler = vi.hoisted(() => new Map<string, (time: number, delta: number) => void>());
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: (id: string, tick: (time: number, delta: number) => void) => {
            scheduler.set(id, tick);
        },
        unregister: (id: string) => {
            scheduler.delete(id);
        },
    },
}));

function masterAccumulator(): Float32Array {
    for (const meter of hardware.meters) {
        for (const [message] of meter.port.postMessage.mock.calls) {
            if (
                typeof message === 'object' &&
                message !== null &&
                'sab' in message &&
                message.sab instanceof SharedArrayBuffer
            ) {
                return new Float32Array(message.sab);
            }
        }
    }
    throw new Error('Actual engine did not publish a master meter SAB');
}

describe('real master peak fanout into mixer displays', () => {
    beforeAll(async () => {
        fillAudioEngineToken();
        await initializeAudioEngine();
    });
    afterAll(async () => {
        resetAudioGraph();
        await getAudioContext().close();
        vi.unstubAllGlobals();
    });

    it('shares the actual drained master sample between the peak hold and both sides in one frame', () => {
        // Only their ratio is the meter's to use, so no amplitude here equals a level the accumulator holds.
        const sides = { left: 0.375, right: 0.1875 };
        const tapAnalyser = (side: keyof typeof sides) => {
            const analyser = hardware.createMockAudioNode('analyser');
            analyser.getFloatTimeDomainData.mockImplementation((samples: Float32Array) => {
                samples.fill(sides[side]);
            });
            return analyser;
        };
        // The display tap is built on the first meter read, so its two analysers are the next ones made.
        hardware.context.createAnalyser
            .mockImplementationOnce(() => tapAnalyser('left'))
            .mockImplementationOnce(() => tapAnalyser('right'));
        const sideValues = () => screen.getAllByRole('meter').map((meter) => meter.getAttribute('aria-valuetext'));
        render(
            <TooltipProvider>
                <MixerLevelReadout channelName="Master" trackId={null} control={null} value={null} />
            </TooltipProvider>
        );
        const accumulator = masterAccumulator();
        accumulator[0] = 0.5;
        const firstReader = getMasterPeakLevel(1234);
        expect(firstReader).toBe(0.5);
        expect(accumulator[0]).toBe(0);
        expect(scheduler.size).toBe(3);
        const hold = screen.getByTitle('Peak n/a');
        for (const tick of scheduler.values()) {
            act(() => tick(1234, 16));
        }
        expect(hold).toHaveAttribute('title', 'Peak -6.0 dB. Click to reset');
        expect(sideValues()).toEqual(['-6.0 dB', '-12.0 dB']);
        accumulator[0] = 0.25;
        sides.left = 0.1875;
        for (const tick of scheduler.values()) {
            act(() => tick(1235, 16));
        }
        expect(accumulator[0]).toBe(0);
        expect(hold).toHaveAttribute('title', 'Peak -6.0 dB. Click to reset');
        expect(sideValues()).toEqual(['-12.0 dB', '-12.0 dB']);
        sides.left = 0;
        sides.right = 0;
        for (const tick of scheduler.values()) {
            act(() => tick(1236, 16));
        }
        expect(sideValues()).toEqual(['-60.0 dB', '-60.0 dB']);
        expect(hold).toHaveAttribute('title', 'Peak -6.0 dB. Click to reset');
        fireEvent.click(hold);
        expect(hold).toHaveAttribute('title', 'Peak -∞ dB. Click to reset');
        accumulator[0] = 1;
        sides.left = 0.375;
        for (const tick of scheduler.values()) {
            act(() => tick(1237, 16));
        }
        expect(sideValues()).toEqual(['0.0 dB', '-60.0 dB']);
        expect(hold).toHaveAttribute('title', 'Peak 0.0 dB. Click to reset');
    });
});
