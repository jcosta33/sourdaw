import { describe, expect, it, vi } from 'vitest';

const send_native_live_midi_channel = vi.hoisted(() => vi.fn(async () => true));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    sendNativeLiveMidiChannel: send_native_live_midi_channel,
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
});
