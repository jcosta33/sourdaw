import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureHistoryAudioBufferReferences,
    configureLiveAudioBufferReferences,
    holdAudioBufferForSession,
} from '#/modules/AudioEngine/useCases';

import { describeLoopSlotCell } from '../../helpers/describeLoopSlotCell';
import { LoopSlotDisc } from '../LoopSlotDisc';

import type { LoopSlot } from '../../../stores/loopStationStore';

const mocks = vi.hoisted(() => ({ createReader: vi.fn() }));

vi.mock('../../../useCases/loopStation/createSlotPlaybackProgressReader', () => ({
    createSlotPlaybackProgressReader: mocks.createReader,
}));

/** One channel of 72 samples, all at one level, so every line of the drawn sound has the same reach. */
class LevelBuffer {
    readonly numberOfChannels = 1;
    readonly sampleRate = 48_000;
    readonly length = 72;
    readonly duration = 72 / 48_000;
    private readonly samples: Float32Array<ArrayBuffer>;

    constructor(level: number) {
        this.samples = new Float32Array(72).fill(level);
    }

    getChannelData(): Float32Array<ArrayBuffer> {
        return this.samples;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>): void {
        destination.set(this.samples.subarray(0, destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>): void {
        this.samples.set(source);
    }
}

// The first line points straight up: from radius 14 to 23.5 at full level, or to 15.98 at the floor.
const LOUD_FIRST_LINE = 'M27.00 13.00L27.00 3.50M';
const SILENT_FIRST_LINE = 'M27.00 13.00L27.00 11.02M';

const layer = { id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

function slotWith(overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id: 'slot-1',
        trackId: 't1',
        row: 0,
        column: 0,
        state: 'stopped',
        lengthBeats: 4,
        layers: [layer],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0,
        ...overrides,
    };
}

function disc(slot: LoopSlot) {
    return (
        <LoopSlotDisc
            slot={slot}
            disc={describeLoopSlotCell(slot, true).disc}
            lit={false}
            label="Disc"
            keyShortcuts={undefined}
            onPress={() => undefined}
        />
    );
}

function load(bufferId: string, level: number): Promise<void> {
    return act(() => {
        holdAudioBufferForSession({ bufferId, buffer: new LevelBuffer(level) });
        return Promise.resolve();
    });
}

const sound = (container: HTMLElement) => container.querySelector('path[data-sound]');
const soundPath = (container: HTMLElement) => sound(container)?.getAttribute('d') ?? '';
const hand = (container: HTMLElement) => container.querySelector<SVGSVGElement>('[data-hand]');

describe('LoopSlotDisc', () => {
    let frames: FrameRequestCallback[];

    beforeEach(() => {
        frames = [];
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => frames.push(frame));
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
        mocks.createReader.mockReturnValue(null);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        mocks.createReader.mockReset();
    });

    it('draws no sound until the audio arrives, then draws all 72 lines of it', async () => {
        const { container } = render(disc(slotWith({ audioBufferId: 'late' })));
        expect(sound(container)).toBeNull();

        await load('late', 1);

        expect(soundPath(container).startsWith(LOUD_FIRST_LINE)).toBe(true);
        expect(soundPath(container).match(/M/g)).toHaveLength(72);
        expect(sound(container)).toHaveAttribute('data-sound', 'stopped');
    });

    it('draws no ring of sound for a loop with no audio', () => {
        const { container } = render(disc(slotWith()));

        expect(sound(container)).toBeNull();
        expect(container.querySelector('[data-glyph="play"]')).not.toBeNull();
    });

    it('draws the audio the slot points at now, as an overdub, Undo or Redo changes it', async () => {
        await load('take', 1);
        await load('take-undone', 0);
        const view = render(disc(slotWith({ audioBufferId: 'take' })));
        expect(soundPath(view.container).startsWith(LOUD_FIRST_LINE)).toBe(true);

        view.rerender(disc(slotWith({ audioBufferId: 'take-undone' })));

        expect(soundPath(view.container).startsWith(SILENT_FIRST_LINE)).toBe(true);
    });

    it('draws the sound again when new audio is written under the same id', async () => {
        await load('rewritten', 1);
        const { container } = render(disc(slotWith({ audioBufferId: 'rewritten' })));
        expect(soundPath(container).startsWith(LOUD_FIRST_LINE)).toBe(true);

        await load('rewritten', 0);

        expect(soundPath(container).startsWith(SILENT_FIRST_LINE)).toBe(true);
    });

    it('keeps the sound while overdubbing, inside a 2px ring that never crosses it', async () => {
        await load('dubbed', 1);
        const { container } = render(disc(slotWith({ state: 'overdubbing', audioBufferId: 'dubbed' })));

        const ring = container.querySelector('circle');

        expect(sound(container)).toHaveAttribute('data-sound', 'playing');
        // 2.25 units of the 54 grid are 2px on the 48px disc, and the sound reaches radius 23.5.
        expect(ring).toHaveAttribute('stroke-width', '2.25');
        expect(Number(ring?.getAttribute('r')) - 2.25 / 2).toBeGreaterThan(23.5);
    });

    it('shows the recording ring and no sound while a first pass records', async () => {
        await load('recording', 1);
        const { container } = render(disc(slotWith({ state: 'recording', layers: [], audioBufferId: 'recording' })));

        expect(sound(container)).toBeNull();
        expect(container.querySelector('circle')).toHaveAttribute('r', '20');
    });

    it('does not keep the audio it draws in the cache', async () => {
        configureLiveAudioBufferReferences(() => []);
        configureHistoryAudioBufferReferences(() => []);
        await load('drawn', 1);
        const { container } = render(disc(slotWith({ audioBufferId: 'drawn' })));
        expect(sound(container)).not.toBeNull();

        // The cache keeps 64 unprotected buffers, so this many newer ones push out every older one.
        for (let index = 0; index < 64; index += 1) {
            await load(`newer-${index}`, 1);
        }

        expect(sound(container)).toBeNull();
    });

    it('turns the hand of a playing loop by its playback fraction, and stops when it stops', () => {
        let fraction = 0.25;
        mocks.createReader.mockReturnValue(() => ({ fraction, completedPasses: 0 }));
        const view = render(disc(slotWith({ state: 'playing' })));
        expect(mocks.createReader).toHaveBeenCalledExactlyOnceWith('slot-1');
        expect(hand(view.container)?.style.transform).toBe('rotate(90.00deg)');
        expect(hand(view.container)?.style.visibility).toBe('visible');

        fraction = 0.5;
        frames.at(-1)?.(0);

        expect(hand(view.container)?.style.transform).toBe('rotate(180.00deg)');
        view.rerender(disc(slotWith()));
        expect(hand(view.container)).toBeNull();
        expect(window.cancelAnimationFrame).toHaveBeenLastCalledWith(frames.length);
    });

    it('hides the hand until the loop’s voice sounds, then turns it', () => {
        const { container } = render(disc(slotWith({ state: 'playing' })));
        expect(hand(container)?.style.visibility).toBe('hidden');

        mocks.createReader.mockReturnValue(() => ({ fraction: 0.75, completedPasses: 0 }));
        frames.at(-1)?.(0);

        expect(hand(container)?.style.visibility).toBe('visible');
        expect(hand(container)?.style.transform).toBe('rotate(270.00deg)');
    });

    it.each(['stopped', 'ready', 'overdubbing', 'recording', 'waiting'] as const)('draws no hand while %s', (state) => {
        const { container } = render(disc(slotWith({ state })));

        expect(hand(container)).toBeNull();
        expect(mocks.createReader).not.toHaveBeenCalled();
    });
});
