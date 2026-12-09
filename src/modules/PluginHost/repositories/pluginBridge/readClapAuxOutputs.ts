import { desktopInvoke } from '#/utils/desktopBridge';

type Output = Readonly<{ portId: number; name: string; layoutWitness: string }>;

function isOutput(value: unknown): value is Output {
    return (
        typeof value === 'object' &&
        value !== null &&
        'portId' in value &&
        typeof value.portId === 'number' &&
        Number.isInteger(value.portId) &&
        value.portId >= 0 &&
        value.portId < 0xffffffff &&
        'name' in value &&
        typeof value.name === 'string' &&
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
