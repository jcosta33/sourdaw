import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { notifyInputReset } from '../../../repositories/webMidi/notifyInputReset';
import { disposeWebMidiSubscriptions } from '../disposeWebMidiSubscriptions';
import { subscribeToInputReset } from '../subscribeToInputReset';

const logger_warn = vi.hoisted(() => vi.fn());

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: logger_warn, error: vi.fn(), info: vi.fn() } }));

describe('subscribeToInputReset (#7685)', () => {
    const release = vi.fn<(request: Record<string, unknown>) => Promise<void>>(async () => undefined);

    beforeEach(() => {
        release.mockReset();
        release.mockImplementation(async () => undefined);
        logger_warn.mockClear();
        injectDependencies(subscribeToInputReset, { releaseNativeLiveHolds: release });
    });

    afterEach(() => {
        disposeWebMidiSubscriptions();
    });

    it('releases every hold on every channel when the live input is reset', () => {
        subscribeToInputReset();

        notifyInputReset();

        expect(release.mock.calls).toEqual([[{}]]);
    });

    it('releases nothing before the input is reset', () => {
        subscribeToInputReset();

        expect(release).not.toHaveBeenCalled();
    });

    it('listens once however often it is asked to', () => {
        subscribeToInputReset();
        subscribeToInputReset();

        notifyInputReset();

        expect(release).toHaveBeenCalledTimes(1);
    });

    it('stops listening once the subscriptions are disposed', () => {
        subscribeToInputReset();
        disposeWebMidiSubscriptions();

        notifyInputReset();

        expect(release).not.toHaveBeenCalled();
    });

    it('reports a release the session could not carry through the log', async () => {
        release.mockRejectedValueOnce(new Error('bridge closed'));
        subscribeToInputReset();

        notifyInputReset();
        await Promise.resolve();
        await Promise.resolve();

        expect(logger_warn).toHaveBeenCalledTimes(1);
    });
});
