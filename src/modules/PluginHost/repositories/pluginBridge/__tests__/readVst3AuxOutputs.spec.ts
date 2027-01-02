import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke } from '#/utils/desktopBridge';

import { readVst3AuxOutputs } from '../readVst3AuxOutputs';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    desktopInvoke: vi.fn(),
}));

const INSTANCE_ID = 'loaded-vst3-instrument';
const MONO_RETURN = { portName: 'Mono Return', layoutWitness: '57', channelCount: 1 };

describe('readVst3AuxOutputs', () => {
    beforeEach(() => {
        vi.mocked(desktopInvoke).mockReset();
    });

    it(
        'requests outputs for the named instance and returns port names, layout witnesses, and channel counts in host order',
        async () => {
        const outputs = [{ portName: 'Return B', layoutWitness: '57', channelCount: 2 }, MONO_RETURN];
        vi.mocked(desktopInvoke).mockResolvedValueOnce(outputs);

        await expect(readVst3AuxOutputs(INSTANCE_ID)).resolves.toEqual(outputs);
        expect(desktopInvoke).toHaveBeenCalledExactlyOnceWith('read_vst3_aux_outputs', { instanceId: INSTANCE_ID });
    });

    it.each([
        { description: 'a non-array payload', reply: { portName: 'Mono Return' } },
        { description: 'an empty portName', reply: [MONO_RETURN, { ...MONO_RETURN, portName: '' }] },
        { description: 'a non-string portName', reply: [{ ...MONO_RETURN, portName: 12 }] },
        {
            description: 'duplicate portName entries',
            reply: [MONO_RETURN, { portName: 'Mono Return', layoutWitness: '57', channelCount: 2 }],
        },
        ...[undefined, 0, 3, '1', null].map((channelCount) => ({
            description: `invalid channel count ${String(channelCount)}`,
            reply: [MONO_RETURN, { ...MONO_RETURN, portName: 'Return B', channelCount }],
        })),
        {
            description: 'an invalid layoutWitness beside a valid port',
            reply: [MONO_RETURN, { ...MONO_RETURN, portName: 'Return B', layoutWitness: '0' }],
        },
        {
            description: 'more ports than the IPC contract allows',
            reply: Array.from({ length: 65 }, (_, index) => ({ ...MONO_RETURN, portName: `Aux ${index}` })),
        },
    ])('rejects the complete response for $description', async ({ reply }) => {
        vi.mocked(desktopInvoke).mockResolvedValueOnce(reply);

        await expect(readVst3AuxOutputs(INSTANCE_ID)).rejects.toMatchObject({
            name: 'TypeError',
            message: 'The native VST3 auxiliary output list is unavailable.',
        });
        expect(desktopInvoke).toHaveBeenCalledExactlyOnceWith('read_vst3_aux_outputs', { instanceId: INSTANCE_ID });
    });
});
