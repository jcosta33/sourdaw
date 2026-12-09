import { desktopInvoke } from '#/utils/desktopBridge';

type Output = Readonly<{ portId: number; name: string; layoutWitness: string; channelCount: 1 | 2 }>;

function isClapPortId(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 0xffffffff;
}

function isOutput(value: unknown): value is Output {
    return (
        typeof value === 'object' &&
        value !== null &&
        'portId' in value &&
        isClapPortId(value.portId) &&
        'name' in value &&
        typeof value.name === 'string' &&
        'channelCount' in value &&
        (value.channelCount === 1 || value.channelCount === 2) &&
        'layoutWitness' in value &&
        typeof value.layoutWitness === 'string' &&
        /^[1-9][0-9]{0,19}$/.test(value.layoutWitness)
    );
}

export async function readClapAuxOutputs(instanceId: string): Promise<readonly Output[]> {
    const result: unknown = await desktopInvoke('read_clap_aux_outputs', { instanceId });
    if (!Array.isArray(result) || result.length > 64 || !result.every(isOutput)) {
        throw new TypeError('The native CLAP auxiliary output list is unavailable.');
    }
    return result;
}
