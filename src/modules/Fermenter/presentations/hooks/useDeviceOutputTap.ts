/**
 * An AnalyserNode on this device's own output, for as long as `active`. It reads the signal the device sends
 * into its track, before the track's chain goes on.
 */
import { useEffect, useState } from 'react';

import { getDeviceOutputNode, isEngineAudioAvailable } from '#/modules/AudioEngine/useCases';

import { SPECTRUM_FFT_SIZE } from '../../models/FermenterSpectrum';

/** How often a node that was not there yet, or has been replaced or cut, is looked for. */
export const TAP_POLL_MS = 250;

export type DeviceOutputTap = {
    analyser: AnalyserNode | null;
    /** False where the engine could not start, so that no output can ever be read. */
    engineAvailable: boolean;
};

export function useDeviceOutputTap(deviceId: string, active: boolean): DeviceOutputTap {
    const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
    const engineAvailable = isEngineAudioAvailable();

    useEffect(() => {
        if (!active || !engineAvailable) {
            return undefined;
        }

        let tapped: { node: AudioNode; analyser: AnalyserNode } | null = null;

        function release(): void {
            if (tapped) {
                // The engine may have cut the connection; laid again, there is surely one to remove.
                tapped.node.connect(tapped.analyser);
                tapped.node.disconnect(tapped.analyser);
                tapped = null;
            }
        }

        function follow(): void {
            const node = getDeviceOutputNode(deviceId);
            if (node !== (tapped?.node ?? null)) {
                release();
                if (node) {
                    const created = node.context.createAnalyser();
                    created.fftSize = SPECTRUM_FFT_SIZE;
                    tapped = { node, analyser: created };
                }
                setAnalyser(tapped?.analyser ?? null);
            }
            // A chain rebuild disconnects everything from a device's node. Connecting again restores ours, and
            // does nothing where it still stands.
            tapped?.node.connect(tapped.analyser);
        }

        const first = window.setTimeout(follow, 0);
        const poll = window.setInterval(follow, TAP_POLL_MS);

        return () => {
            window.clearTimeout(first);
            window.clearInterval(poll);
            release();
            setAnalyser(null);
        };
    }, [deviceId, active, engineAvailable]);

    return { analyser, engineAvailable };
}
