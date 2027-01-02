export type AudioDeviceKindCounts = {
    readonly inputs: number;
    readonly outputs: number;
};

/**
 * Count audio input/output devices by kind without requesting microphone permission
 * or reading personal device labels.
 */
export async function countAudioDevicesByKind(): Promise<AudioDeviceKindCounts | null> {
    if (
        typeof navigator === 'undefined' ||
        navigator.mediaDevices === undefined ||
        typeof navigator.mediaDevices.enumerateDevices !== 'function'
    ) {
        return null;
    }
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        let inputs = 0;
        let outputs = 0;
        for (const device of devices) {
            if (device.kind === 'audioinput') {
                inputs += 1;
            } else if (device.kind === 'audiooutput') {
                outputs += 1;
            }
        }
        return { inputs, outputs };
    } catch {
        return null;
    }
}
