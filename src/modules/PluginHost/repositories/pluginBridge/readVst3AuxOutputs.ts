import { desktopInvoke } from '#/utils/desktopBridge';

type Output = Readonly<{ portName: string; layoutWitness: string; channelCount: 1 | 2 }>;

function isOutput(value: unknown): value is Output {
    return (
        typeof value === 'object' &&
        value !== null &&
        'portName' in value &&
        typeof value.portName === 'string' &&
        value.portName.length > 0 &&
        'channelCount' in value &&
        (value.channelCount === 1 || value.channelCount === 2) &&
        'layoutWitness' in value &&
        typeof value.layoutWitness === 'string' &&
        /^[1-9][0-9]{0,19}$/.test(value.layoutWitness)
    );
}

export async function readVst3AuxOutputs(instanceId: string): Promise<readonly Output[]> {
    const result: unknown = await desktopInvoke('read_vst3_aux_outputs', { instanceId });
    if (
        !Array.isArray(result) ||
        result.length > 64 ||
        !result.every(isOutput) ||
        new Set(result.map((output) => output.portName)).size !== result.length
    ) {
        throw new TypeError('The native VST3 auxiliary output list is unavailable.');
    }
    return result;
}
