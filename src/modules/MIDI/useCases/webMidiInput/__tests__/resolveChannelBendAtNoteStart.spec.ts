import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getDefaultBendRangeSemitones: () => 48,
}));

import { channelPitchBendState } from '../../../repositories/webMidi/channelPitchBendState';
import { resetChannelControllerState } from '../../../repositories/webMidi/resetChannelControllerState';
import { resolveChannelBendAtNoteStart } from '../resolveChannelBendAtNoteStart';

describe('resolveChannelBendAtNoteStart', () => {
    beforeEach(() => {
        channelPitchBendState.clear();
        resetChannelControllerState();
    });

    it('falls back to the zone master wheel when an MPE member has ownPitchBend === 0', () => {
        channelPitchBendState.set(0, 4096);

        expect(resolveChannelBendAtNoteStart({ channel: 3, mpeEnabled: true, ownPitchBend: 0 })).toStrictEqual({
            pitchBend: 4096,
            bendRangeSemitones: 2,
            detuneCents: 100,
        });
    });

    it('returns undefined when an MPE member has ownPitchBend === 0 and the master wheel is centered', () => {
        channelPitchBendState.set(0, 0);

        expect(resolveChannelBendAtNoteStart({ channel: 3, mpeEnabled: true, ownPitchBend: 0 })).toBeUndefined();
    });

    it('returns undefined when an MPE member carries a non-zero ownPitchBend even if the master wheel is held', () => {
        channelPitchBendState.set(0, 4096);

        expect(resolveChannelBendAtNoteStart({ channel: 3, mpeEnabled: true, ownPitchBend: 4608 })).toBeUndefined();
    });

    it('uses admittedWheels.master for an unbent MPE member when admittedWheels is provided', () => {
        channelPitchBendState.set(0, 4096);

        expect(
            resolveChannelBendAtNoteStart({
                channel: 3,
                mpeEnabled: true,
                ownPitchBend: undefined,
                admittedWheels: { channel: 0, master: -2048 },
            })
        ).toStrictEqual({
            pitchBend: -2048,
            bendRangeSemitones: 2,
            detuneCents: -50,
        });
    });

    it('uses the channel own wheel when MPE is disabled', () => {
        channelPitchBendState.set(2, 4096);

        expect(resolveChannelBendAtNoteStart({ channel: 2, mpeEnabled: false, ownPitchBend: undefined })).toStrictEqual(
            {
                pitchBend: 4096,
                bendRangeSemitones: 2,
                detuneCents: 100,
            }
        );
    });
});
