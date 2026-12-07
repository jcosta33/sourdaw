import { describe, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';

import { createAuditionOutput } from '../createAuditionOutput';

function fixture(channels: number) {
    const context = createMockAudioContext();
    Object.assign(context.destination, {
        maxChannelCount: channels,
        channelCount: 2,
        channelInterpretation: 'speakers',
    });
    return { context, output: createAuditionOutput(context as unknown as AudioContext) };
}

function intent() {
    const controller = new AbortController();
    return {
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted,
        release: vi.fn(() => controller.abort()),
    };
}

describe('createAuditionOutput', () => {
    it('maps Cue to the last two discrete outputs while Main remains connected', () => {
        const { context, output } = fixture(4);
        const preview = intent();
        expect(output.availability()).toBe('available');
        expect(output.admitCue(preview)).toBe(true);
        expect(output.resolveCue(preview)).not.toBeNull();
        expect(context.destination.channelCount).toBe(4);
        expect(context.destination.channelInterpretation).toBe('discrete');
        const splitter = context.createChannelSplitter.mock.results[0]?.value;
        const merger = context.createChannelMerger.mock.results[0]?.value;
        expect(splitter?.connect).toHaveBeenCalledWith(merger, 0, 2);
        expect(splitter?.connect).toHaveBeenCalledWith(merger, 1, 3);
        expect(merger?.connect).toHaveBeenCalledWith(context.destination);
        expect(output.main.connect).toHaveBeenCalledWith(context.destination);
        output.dispose();
        expect(preview.signal.aborted).toBe(true);
        expect(output.resolveCue(preview)).toBeNull();
    });

    it('closes admission before abort callbacks and drops Cue before a stereo switch', () => {
        const { context, output } = fixture(4);
        const preview = intent();
        const reentrant = intent();
        expect(output.admitCue(preview)).toBe(true);
        preview.signal.addEventListener('abort', () => {
            expect(output.admitCue(reentrant)).toBe(false);
        });
        output.beginSwitch();
        expect(preview.signal.aborted).toBe(true);
        expect(output.availability()).toBe('unavailable');
        expect(output.resolveCue(reentrant)).toBeNull();
        expect(context.destination.channelCount).toBe(2);
        Object.assign(context.destination, { maxChannelCount: 2 });
        output.endSwitch();
        expect(output.availability()).toBe('stereo');
        expect(output.admitCue(intent())).toBe(false);
        expect(output.main.disconnect).not.toHaveBeenCalled();
    });

    it('publishes loss of a vanished Cue sink once and admits only a fresh request after recovery', () => {
        const { context, output } = fixture(4);
        const old = intent();
        expect(output.admitCue(old)).toBe(true);
        const cue = output.resolveCue(old);
        const merger = context.createChannelMerger.mock.results[0]?.value;
        const observed: string[] = [];
        const unsubscribe = output.subscribe(() => observed.push(output.availability()));
        const setCount = vi.fn();
        Object.defineProperty(context.destination, 'channelCount', {
            configurable: true,
            get: () => 4,
            set: setCount,
        });
        Object.assign(context.destination, { maxChannelCount: 0 });
        output.refresh();
        expect(old.signal.aborted).toBe(true);
        expect(output.resolveCue(old)).toBeNull();
        expect(cue?.disconnect).toHaveBeenCalled();
        expect(merger?.disconnect).toHaveBeenCalled();
        expect(output.availability()).toBe('stereo');
        expect(observed).toEqual(['stereo']);
        expect(setCount).not.toHaveBeenCalled();
        expect(output.main.connect).toHaveBeenCalledOnce();
        expect(output.main.connect).toHaveBeenCalledWith(context.destination);
        expect(output.main.disconnect).not.toHaveBeenCalled();

        output.refresh();
        expect(observed).toEqual(['stereo']);
        unsubscribe();
        Object.defineProperty(context.destination, 'channelCount', { configurable: true, writable: true, value: 4 });
        Object.assign(context.destination, { maxChannelCount: 4 });
        output.refresh();
        expect(output.availability()).toBe('available');
        expect(output.admitCue(old)).toBe(false);
        expect(output.admitCue(intent())).toBe(true);
        expect(observed).toEqual(['stereo']);
        expect(output.main.disconnect).not.toHaveBeenCalled();
    });

    it('keeps the discrete layout if Cue cannot be detached before an output switch', () => {
        const { context, output } = fixture(4);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        const cue = context.createGain.mock.results[1]?.value;
        if (!cue) {
            throw new Error('Expected Cue input');
        }
        cue.disconnect.mockImplementationOnce(() => {
            throw new Error('disconnect failed');
        });
        expect(output.beginSwitch()).toBe(false);
        expect(preview.signal.aborted).toBe(true);
        expect(output.availability()).toBe('unavailable');
        expect(context.destination.channelCount).toBe(4);
        expect(context.destination.channelInterpretation).toBe('discrete');
    });

    it('recovers after a failed switch and admits only a fresh Cue request', () => {
        const { context, output } = fixture(4);
        const old = intent();
        expect(output.admitCue(old)).toBe(true);
        const cue = context.createGain.mock.results[1]?.value;
        if (!cue) {
            throw new Error('Expected Cue input');
        }
        cue.disconnect.mockImplementationOnce(() => {
            throw new Error('disconnect failed');
        });
        expect(output.beginSwitch()).toBe(false);
        output.refresh();
        expect(output.availability()).toBe('available');
        expect(output.resolveCue(old)).toBeNull();
        expect(output.admitCue(intent())).toBe(true);
    });

    it('restores an explicitly mono destination after retiring Cue', () => {
        const context = createMockAudioContext();
        Object.assign(context.destination, { maxChannelCount: 4, channelCount: 1, channelInterpretation: 'speakers' });
        const output = createAuditionOutput(context as unknown as AudioContext);
        expect(output.availability()).toBe('available');
        expect(output.main.channelCount).toBe(1);
        expect(output.main.channelInterpretation).toBe('speakers');
        expect(output.beginSwitch()).toBe(true);
        expect(context.destination.channelCount).toBe(1);
        expect(output.main.channelCount).toBe(1);
        expect(context.destination.channelInterpretation).toBe('speakers');
    });

    it('keeps a discrete stereo destination discrete on Main through Cue expansion', () => {
        const context = createMockAudioContext();
        Object.assign(context.destination, { maxChannelCount: 4, channelCount: 2, channelInterpretation: 'discrete' });
        const output = createAuditionOutput(context as unknown as AudioContext);
        expect(output.main.channelCount).toBe(2);
        expect(output.main.channelInterpretation).toBe('discrete');
        expect(output.beginSwitch()).toBe(true);
        expect(context.destination.channelCount).toBe(2);
        expect(context.destination.channelInterpretation).toBe('discrete');
    });

    it('permits output switching when the current sink has no channels and no Cue layout was applied', () => {
        const context = createMockAudioContext();
        Object.assign(context.destination, { maxChannelCount: 0 });
        const setCount = vi.fn(() => {
            throw new Error('no channels');
        });
        Object.defineProperty(context.destination, 'channelCount', { configurable: true, get: () => 2, set: setCount });
        const output = createAuditionOutput(context as unknown as AudioContext);
        expect(output.availability()).toBe('stereo');
        expect(output.beginSwitch()).toBe(true);
        expect(setCount).not.toHaveBeenCalled();
    });

    it('retires active Cue and folds Main when a four-channel sink falls to mono', () => {
        const context = createMockAudioContext();
        let maximum = 4;
        let count = 2;
        Object.defineProperties(context.destination, {
            maxChannelCount: { configurable: true, get: () => maximum },
            channelCount: {
                configurable: true,
                get: () => count,
                set: (value: number) => {
                    if (value > maximum) {
                        throw new Error('exceeds sink');
                    }
                    count = value;
                },
            },
        });
        const output = createAuditionOutput(context as unknown as AudioContext);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        maximum = 1;
        output.refresh();
        expect(preview.signal.aborted).toBe(true);
        expect(output.availability()).toBe('stereo');
        expect(context.destination.channelCount).toBe(1);
        expect(output.main.channelCount).toBe(1);
        expect(output.main.channelInterpretation).toBe('speakers');
    });

    it('permits switching away from a vanished active Cue sink after detaching its edges', () => {
        const context = createMockAudioContext();
        let maximum = 4;
        let count = 2;
        Object.defineProperties(context.destination, {
            maxChannelCount: { configurable: true, get: () => maximum },
            channelCount: {
                configurable: true,
                get: () => count,
                set: (value: number) => {
                    if (value > maximum) {
                        throw new Error('exceeds sink');
                    }
                    count = value;
                },
            },
        });
        const output = createAuditionOutput(context as unknown as AudioContext);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        maximum = 0;
        expect(output.beginSwitch()).toBe(true);
        expect(preview.signal.aborted).toBe(true);
        maximum = 2;
        output.endSwitch();
        expect(context.destination.channelCount).toBe(2);
        expect(output.availability()).toBe('stereo');
    });

    it('allows switching after Cue detaches even if the old layout cannot be restored', () => {
        const context = createMockAudioContext();
        let count = 2;
        let rejectStereo = false;
        Object.defineProperties(context.destination, {
            maxChannelCount: { configurable: true, get: () => 4 },
            channelCount: {
                configurable: true,
                get: () => count,
                set: (value: number) => {
                    if (value === 2 && rejectStereo) {
                        throw new Error('old sink refused');
                    }
                    count = value;
                },
            },
        });
        const output = createAuditionOutput(context as unknown as AudioContext);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        rejectStereo = true;
        expect(output.beginSwitch()).toBe(true);
        expect(preview.signal.aborted).toBe(true);
        expect(output.availability()).toBe('unavailable');
        expect(context.createChannelMerger.mock.results[0]?.value.disconnect).toHaveBeenCalled();
        rejectStereo = false;
        output.endSwitch();
        expect(output.availability()).toBe('available');
        expect(output.resolveCue(preview)).toBeNull();
    });

    it('does not rebuild Cue if disposal occurs from an abort callback during refresh', () => {
        const { context, output } = fixture(4);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        preview.signal.addEventListener('abort', () => output.dispose());
        output.refresh();
        expect(output.availability()).toBe('unavailable');
        expect(output.admitCue(intent())).toBe(false);
        expect(context.destination.channelCount).toBe(2);
    });

    it('refuses a silent sink or closed context and recovers only for a fresh gesture', () => {
        const { context, output } = fixture(4);
        const preview = intent();
        expect(output.admitCue(preview)).toBe(true);
        Object.assign(context, { sinkId: { type: 'none' } });
        output.refresh();
        expect(preview.signal.aborted).toBe(true);
        expect(output.availability()).toBe('unavailable');
        expect(output.admitCue(intent())).toBe(false);
        Object.assign(context, { sinkId: '', state: 'closed' });
        output.refresh();
        expect(output.availability()).toBe('unavailable');
        Object.assign(context, { state: 'running' });
        output.refresh();
        expect(output.availability()).toBe('available');
        expect(output.resolveCue(preview)).toBeNull();
    });

    it('fails closed when the destination refuses the four-channel layout', () => {
        const context = createMockAudioContext();
        Object.assign(context.destination, { maxChannelCount: 4 });
        Object.defineProperty(context.destination, 'channelCount', {
            configurable: true,
            get: () => 2,
            set: (value: number) => {
                if (value === 4) {
                    throw new Error('unsupported');
                }
            },
        });
        const output = createAuditionOutput(context as unknown as AudioContext);
        expect(output.availability()).toBe('unavailable');
        expect(output.admitCue(intent())).toBe(false);
        expect(output.main.connect).toHaveBeenCalledWith(context.destination);
    });

    it('retires Cue on native authority and requires fresh admission when released', () => {
        const { output } = fixture(4);
        const prior = intent();
        expect(output.admitCue(prior)).toBe(true);
        output.setNativeOwned(true);
        expect(prior.signal.aborted).toBe(true);
        expect(output.availability()).toBe('native');
        output.setNativeOwned(false);
        expect(output.availability()).toBe('available');
        expect(output.resolveCue(prior)).toBeNull();
        expect(output.admitCue(intent())).toBe(true);
    });
});
