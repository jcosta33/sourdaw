/**
 * The renderer's one route for a live channel message to a native-carried
 * hosted instrument (#7685).
 *
 * What decides whether the message sounds is that the batch carries the
 * message the caller stated, as a `send-midi-channel` (the player's own
 * message, whose pedal no transport edge lifts), and that a caller with no
 * session is told so rather than believing the engine took it.
 */

import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { type AudioGraphApplyResult, type AudioGraphBackend } from '../../../models/AudioGraphBackend';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { sendNativeLiveMidiChannel } from '../sendNativeLiveMidiChannel';

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

function armedSession(): Mock<AudioGraphBackend['apply']> {
    const apply = vi.fn<AudioGraphBackend['apply']>(async () => APPLIED);
    nativeLiveGraphSession.backend = {
        backendId: 'stub-backend',
        apply,
        dispose: () => {},
    };
    return apply;
}

describe('sendNativeLiveMidiChannel', () => {
    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.pending = Promise.resolve();
    });

    it('sends one send-midi-channel batch carrying the stated message while a session is armed', async () => {
        const apply = armedSession();

        await expect(
            sendNativeLiveMidiChannel({
                trackId: 'track-1',
                deviceId: 'device-a',
                channel: 5,
                message: { kind: 'control-change', controller: 64, value: 127 },
            })
        ).resolves.toBe(true);

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'send-midi-channel',
                    target: { trackId: 'track-1', deviceId: 'device-a' },
                    channel: 5,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
        });
    });

    it('sends nothing and answers false with no session armed', async () => {
        const apply = armedSession();
        nativeLiveGraphSession.backend = null;

        await expect(
            sendNativeLiveMidiChannel({
                trackId: 'track-1',
                deviceId: 'device-a',
                channel: 0,
                message: { kind: 'pitch-bend', value: 9000 },
            })
        ).resolves.toBe(false);

        expect(apply).not.toHaveBeenCalled();
    });

    it('answers false when the engine refuses the batch', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'send-midi-channel names no hosted device',
        });

        await expect(
            sendNativeLiveMidiChannel({
                trackId: 'track-1',
                deviceId: 'device-gone',
                channel: 0,
                message: { kind: 'control-change', controller: 64, value: 127 },
            })
        ).resolves.toBe(false);

        expect(apply).toHaveBeenCalledTimes(1);
    });

    it('waits behind what the session already has queued', async () => {
        const apply = armedSession();
        const order: string[] = [];
        apply.mockImplementation(async () => {
            order.push('apply');
            return APPLIED;
        });
        let releaseQueued = (): void => {};
        const held = new Promise<void>((resolve) => {
            releaseQueued = () => resolve();
        });
        nativeLiveGraphSession.pending = (async () => {
            await held;
            order.push('queued work finished');
        })();

        const sent = sendNativeLiveMidiChannel({
            trackId: 'track-1',
            deviceId: 'device-a',
            channel: 0,
            message: { kind: 'control-change', controller: 1, value: 20 },
        });
        releaseQueued();

        await expect(sent).resolves.toBe(true);
        expect(order).toEqual(['queued work finished', 'apply']);
    });

    it('holds work queued behind it until its apply settles', async () => {
        const apply = armedSession();
        const order: string[] = [];
        const applied = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementation(() => {
            order.push('apply started');
            return applied.promise;
        });

        const sent = sendNativeLiveMidiChannel({
            trackId: 'track-1',
            deviceId: 'device-a',
            channel: 0,
            message: { kind: 'control-change', controller: 64, value: 127 },
        });
        const behind = queueOnNativeLiveGraphSession(async () => {
            order.push('work behind started');
        });
        await vi.waitFor(() => expect(order).toEqual(['apply started']));
        await Promise.resolve();
        await Promise.resolve();

        expect(order).toEqual(['apply started']);

        applied.resolve(APPLIED);
        await expect(sent).resolves.toBe(true);
        await behind;
        expect(order).toEqual(['apply started', 'work behind started']);
    });

    it.each([
        ['installed by work queued ahead of it, with none armed when it was sent', false],
        ['that replaced the armed one in work queued ahead of it', true],
    ])('sends to the backend %s', async (_name, armedWhenSent) => {
        const outgoing = armedSession();
        if (!armedWhenSent) {
            nativeLiveGraphSession.backend = null;
        }
        const incoming = vi.fn<AudioGraphBackend['apply']>(async () => APPLIED);
        let releaseQueued = (): void => {};
        const held = new Promise<void>((resolve) => {
            releaseQueued = () => resolve();
        });
        nativeLiveGraphSession.pending = (async () => {
            await held;
            nativeLiveGraphSession.backend = { backendId: 'incoming-backend', apply: incoming, dispose: () => {} };
        })();

        const sent = sendNativeLiveMidiChannel({
            trackId: 'track-1',
            deviceId: 'device-a',
            channel: 0,
            message: { kind: 'control-change', controller: 1, value: 20 },
        });
        releaseQueued();

        await expect(sent).resolves.toBe(true);
        expect(incoming).toHaveBeenCalledTimes(1);
        expect(outgoing).not.toHaveBeenCalled();
    });
});
