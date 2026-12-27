import { describe, expect, it, vi } from 'vitest';

const send_native_live_midi_channel = vi.hoisted(() => vi.fn(async () => true));
const release_native_live_holds = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    sendNativeLiveMidiChannel: send_native_live_midi_channel,
    releaseNativeLiveHolds: release_native_live_holds,
}));

const { midiMessageHandlerDependencies } = await import('../midiMessageHandlerDependencies');

describe('midiMessageHandlerDependencies', () => {
    it('hands a live channel message to the engine seam that sends it to the native session', async () => {
        const request = {
            trackId: 'track-1',
            deviceId: 'plugin-1',
            channel: 2,
            message: { kind: 'control-change', controller: 1, value: 40 },
        } as const;

        const accepted = await midiMessageHandlerDependencies.sendNativeLiveMidiChannel(request);

        expect(send_native_live_midi_channel).toHaveBeenCalledWith(request);
        expect(accepted).toBe(true);
    });

    it('hands a hold release to the engine seam that owes the release to the native session', async () => {
        await midiMessageHandlerDependencies.releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });

        expect(release_native_live_holds).toHaveBeenCalledWith({ channel: 2, holds: ['sustain'] });
    });
});
