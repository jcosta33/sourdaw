/**
 * The registered-parameter fold the live chase reads is a registered port
 * (ADR 0065): an unfilled read is a wiring fault and must say so, because a
 * silent "chase nothing" would send an instrument no RPN or NRPN state.
 *
 * Each case imports the port into a fresh module graph, so none depends on
 * another case's fill and nothing ever unfills the slot.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

async function freshPort() {
    const { registeredParameterChase } = await import('../registeredParameterChase');
    return registeredParameterChase;
}

beforeEach(() => {
    vi.resetModules();
});

describe('registeredParameterChase', () => {
    it('refuses a read before the composition root filled it, naming the caller and the registrar', async () => {
        const port = await freshPort();

        expect(() => port.read('readLiveMidiProgramme')).toThrow(
            'readLiveMidiProgramme: the registered-parameter chase is not registered; call configureOfflineRenderProjections() from #/app/configureOfflineRenderProjections (bootstrap does this)'
        );
    });

    it('answers the fold the composition root filled', async () => {
        const port = await freshPort();
        const fold = (messages: readonly { channel: number; controller: number; value: number }[]) => messages;

        port.fill(fold);

        expect(port.read('readLiveMidiProgramme')).toBe(fold);
    });

    it('takes a later fill as the one the readers see', async () => {
        const port = await freshPort();
        const first = () => [];
        const second = () => [];

        port.fill(first);
        port.fill(second);

        expect(port.read('readLiveMidiProgramme')).toBe(second);
    });
});
