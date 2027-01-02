export type AudioDeviceKindCounts = {
    readonly inputs: number;
    readonly outputs: number;
};

function readEnumerateDevices(): (() => Promise<unknown>) | null {
    const nav: unknown = Reflect.get(globalThis, 'navigator');
    if (typeof nav !== 'object' || nav === null) {
        return null;
    }
    const mediaDevices: unknown = Reflect.get(nav, 'mediaDevices');
    if (typeof mediaDevices !== 'object' || mediaDevices === null) {
        return null;
    }
    const enumerateDevices: unknown = Reflect.get(mediaDevices, 'enumerateDevices');
    if (typeof enumerateDevices !== 'function') {
        return null;
    }
    return () => Promise.resolve(Reflect.apply(enumerateDevices, mediaDevices, []));
}

/**
 * Count audio input/output devices by kind without requesting microphone permission
 * or reading personal device labels.
 */
export async function countAudioDevicesByKind(): Promise<AudioDeviceKindCounts | null> {
    const enumerateDevices = readEnumerateDevices();
    if (enumerateDevices === null) {
        return null;
    }
    try {
        const rawDevices = await enumerateDevices();
        if (!Array.isArray(rawDevices)) {
            return null;
        }
        let inputs = 0;
        let outputs = 0;
        for (const device of rawDevices) {
            if (typeof device !== 'object' || device === null) {
                continue;
            }
            const kind: unknown = Reflect.get(device, 'kind');
            if (kind === 'audioinput') {
                inputs += 1;
            } else if (kind === 'audiooutput') {
                outputs += 1;
            }
        }
        return { inputs, outputs };
    } catch {
        return null;
    }
}
