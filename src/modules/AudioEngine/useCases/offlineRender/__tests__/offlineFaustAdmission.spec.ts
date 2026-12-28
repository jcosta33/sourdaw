import { afterEach, describe, expect, it, vi } from 'vitest';

import { createOfflineFaustNotePlan } from '../../../repositories/offlineScheduler/createOfflineFaustNotePlan';
import { renderInSegments } from '../renderInSegments';

class FakeProcessorPort extends EventTarget {
    readonly postMessage = vi.fn();
    readonly start = vi.fn();

    receive(data: object): void {
        this.dispatchEvent(new MessageEvent('message', { data }));
    }
}

class FakeFaustNode extends EventTarget {
    readonly port = new FakeProcessorPort();
}

function fixture() {
    const length = 3501;
    const rate = 48000;
    const buffer = { length, sampleRate: rate } as AudioBuffer;
    const startRendering = vi.fn().mockResolvedValue(buffer);
    const close = vi.fn().mockResolvedValue(undefined);
    const ctx = { length, sampleRate: rate, startRendering, close } as unknown as OfflineAudioContext;
    const node = new FakeFaustNode();
    const plan = createOfflineFaustNotePlan(ctx, node as unknown as AudioWorkletNode);
    const cancelSource = {
        isCancelled: vi.fn().mockReturnValue(false),
        createCancelError: () => new Error('Bounce cancelled'),
    };
    const render = () =>
        renderInSegments({ offlineCtx: ctx, durationSeconds: length / rate, timeoutMs: 20_000, cancelSource });
    const strike = { type: 'keyOn', channel: 5, pitch: 69, velocity: 127 } as const;
    const release = { type: 'keyOff', channel: 5, pitch: 69, velocity: 0 } as const;
    return { node, plan, strike, release, startRendering, close, render, buffer, cancelSource };
}

describe('offline Faust note admission', () => {
    afterEach(() => vi.useRealTimers());

    it('starts the context only after the processor acknowledges the single ordered frame plan', async () => {
        const { node, plan, strike, release, startRendering, render, buffer } = fixture();
        plan.schedule(release, 3329 / 48_000);
        plan.schedule(strike, 137 / 48_000);
        plan.schedule(release, 138 / 48_000);
        plan.schedule(strike);
        plan.schedule(strike, 3457 / 48_000);

        const completed = render();
        expect(startRendering).not.toHaveBeenCalled();
        expect(node.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'admit-offline-faust-notes',
            renderFrames: 3501,
            notes: [
                { ...strike, frame: 0 },
                { ...strike, frame: 256 },
                { ...release, frame: 256 },
                // Multiplying 3329 / 48000 back truncates to 3328. The last
                // request rounds past the partial last block and is omitted.
                { ...release, frame: 3328 },
            ],
        });
        node.port.receive({ type: 'plot' });
        expect(startRendering).not.toHaveBeenCalled();
        node.port.receive({ type: 'ready' });

        await expect(completed).resolves.toBe(buffer);
        expect(startRendering).toHaveBeenCalledTimes(1);
        plan.dispose();
    });

    it('refuses a concurrent render while the first caller owns waiting for the plan', async () => {
        const { node, plan, strike, startRendering, close, render, buffer } = fixture();
        plan.schedule(strike);

        const first = render();
        const second = render();
        expect(() => plan.schedule(strike)).toThrow('Faust offline note plan is closed');

        await expect(second).rejects.toThrow('Offline worklet context was already claimed for rendering');
        expect(startRendering).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(node.port.postMessage).toHaveBeenCalledTimes(1);
        node.port.receive({ type: 'ready' });

        await expect(first).resolves.toBe(buffer);
        await expect(render()).rejects.toThrow('Offline worklet context was already claimed for rendering');
        expect(startRendering).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
        plan.dispose();
    });

    it.each<{
        reason: string;
        trigger: (instance: ReturnType<typeof fixture>) => Promise<void>;
        error: string;
    }>([
        {
            reason: 'refusal',
            trigger: async ({ node }) => {
                node.port.receive({ type: 'error', message: 'bad note plan' });
            },
            error: 'Offline device processor failed: bad note plan',
        },
        {
            reason: 'processor error',
            trigger: async ({ node }) => {
                node.dispatchEvent(new Event('processorerror'));
            },
            error: 'Offline device processor failed: Faust offline processor failed',
        },
        {
            reason: 'disposal',
            trigger: async ({ plan }) => {
                plan.dispose();
            },
            error: 'Offline device processor failed: Faust offline node was disposed',
        },
        {
            reason: 'missing reply',
            trigger: async () => {
                await vi.advanceTimersByTimeAsync(10_000);
            },
            error: 'Offline device processor failed: Faust offline note admission init timeout',
        },
        {
            reason: 'cancel',
            trigger: async ({ cancelSource }) => {
                cancelSource.isCancelled.mockReturnValue(true);
                await vi.advanceTimersByTimeAsync(25);
            },
            error: 'Bounce cancelled',
        },
    ])('settles $reason before starting the context', async ({ trigger, error }) => {
        vi.useFakeTimers();
        const instance = fixture();
        const { node, plan, strike, startRendering, close, render } = instance;
        plan.schedule(strike);
        const result = expect(render()).rejects.toThrow(error);
        await trigger(instance);
        await result;
        await expect(render()).rejects.toThrow('Offline worklet context was already claimed for rendering');
        node.port.receive({ type: 'ready' });
        await Promise.resolve();

        expect(startRendering).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        plan.dispose();
    });
    it('fails before rendering if the processor port cannot post the note plan', async () => {
        const { node, plan, strike, render, startRendering, close } = fixture();
        plan.schedule(strike);
        node.port.postMessage.mockImplementationOnce(() => {
            throw new DOMException('Note plan could not be posted', 'DataCloneError');
        });

        await expect(render()).rejects.toThrow(
            'Offline device processor failed: DataCloneError: Note plan could not be posted'
        );
        expect(startRendering).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);
        plan.dispose();
    });
});
