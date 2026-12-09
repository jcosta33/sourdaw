import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke } from '#/utils/desktopBridge';

import { readClapAuxOutputs } from '../readClapAuxOutputs';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    desktopInvoke: vi.fn(),
}));

const INSTANCE_ID = 'loaded-instrument';
const RETURN_A = { portId: 12, name: 'Return A', layoutWitness: '57', channelCount: 1 };

describe('readClapAuxOutputs', () => {
    beforeEach(() => {
        vi.mocked(desktopInvoke).mockReset();
    });

    it('requests outputs for the named instance and returns the declared IDs, names, and layout witness in host order', async () => {
        const outputs = [{ portId: 13, name: 'Return B', layoutWitness: '57', channelCount: 2 }, RETURN_A];
        vi.mocked(desktopInvoke).mockResolvedValueOnce(outputs);

        await expect(readClapAuxOutputs(INSTANCE_ID)).resolves.toEqual(outputs);
        expect(desktopInvoke).toHaveBeenCalledExactlyOnceWith('read_clap_aux_outputs', { instanceId: INSTANCE_ID });
    });

    it.each([
        ...[undefined, 0, 3, '1', null].map((channelCount) => ({
            description: `invalid channel count ${String(channelCount)}`,
            reply: [RETURN_A, { ...RETURN_A, channelCount }],
        })),
        { description: 'a malformed port beside a valid port', reply: [RETURN_A, { ...RETURN_A, layoutWitness: '0' }] },
        { description: 'more ports than the IPC contract allows', reply: Array.from({ length: 65 }, () => RETURN_A) },
    ])('rejects the complete response for $description', async ({ reply }) => {
        vi.mocked(desktopInvoke).mockResolvedValueOnce(reply);

        await expect(readClapAuxOutputs(INSTANCE_ID)).rejects.toMatchObject({
            name: 'TypeError',
            message: 'The native CLAP auxiliary output list is unavailable.',
        });
        expect(desktopInvoke).toHaveBeenCalledExactlyOnceWith('read_clap_aux_outputs', { instanceId: INSTANCE_ID });
    });
});
