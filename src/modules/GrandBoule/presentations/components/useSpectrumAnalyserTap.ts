import { useEffect, useState } from 'react';

import { SPECTRUM_FFT_SIZE, SPECTRUM_SMOOTHING } from '../helpers/grandBouleSpectrumModel';

type AnalyserContextLike = {
    createAnalyser?: () => AnalyserNode;
};

export function useSpectrumAnalyserTap(sourceAnalyser: AnalyserNode | null, active: boolean): AnalyserNode | null {
    const [dedicatedAnalyser, setDedicatedAnalyser] = useState<AnalyserNode | null>(null);

    useEffect(() => {
        if (!active || sourceAnalyser === null) {
            setDedicatedAnalyser(null);
            return undefined;
        }

        const context: AnalyserContextLike | undefined = sourceAnalyser.context;
        if (context === undefined || typeof context.createAnalyser !== 'function') {
            setDedicatedAnalyser(null);
            return undefined;
        }

        const dedicated = context.createAnalyser();
        dedicated.fftSize = SPECTRUM_FFT_SIZE;
        dedicated.smoothingTimeConstant = SPECTRUM_SMOOTHING;

        try {
            sourceAnalyser.connect(dedicated);
        } catch (error) {
            void error;
            setDedicatedAnalyser(null);
            return undefined;
        }

        setDedicatedAnalyser(dedicated);

        return () => {
            setDedicatedAnalyser(null);
            try {
                sourceAnalyser.connect(dedicated);
                sourceAnalyser.disconnect(dedicated);
            } catch (error) {
                void error;
            }
        };
    }, [sourceAnalyser, active]);

    return dedicatedAnalyser;
}
