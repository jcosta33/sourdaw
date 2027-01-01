import { useEffect, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { measureDutchOvenDecay } from '#/modules/AudioEngine/useCases';

import { type DecayScreenContent } from '../components/decayScreenGeometry';

export type MeasuredDecay = Extract<DecayScreenContent, { kind: 'waiting' | 'decays' | 'failed' }>;

const DEBOUNCE_MS = 150;

function hasSameValues(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * The engine's measured decay for a device's saved values. The last answer stays while the next is computed,
 * and a newer value cancels the measurement still running for this window alone.
 */
export function useDutchOvenDecay(parameterValues: Readonly<Record<string, number>> | undefined): MeasuredDecay {
    const [requested, setRequested] = useState(parameterValues);
    const [measured, setMeasured] = useState<MeasuredDecay>({ kind: 'waiting' });
    if (parameterValues && (!requested || !hasSameValues(requested, parameterValues))) {
        setRequested(parameterValues);
    }

    useEffect(() => {
        if (!requested) {
            return undefined;
        }
        const values = requested;
        const controller = new AbortController();
        async function measure(): Promise<void> {
            try {
                const decay = await measureDutchOvenDecay(values, controller.signal);
                if (controller.signal.aborted) {
                    return;
                }
                if (decay.state === 'decays') {
                    setMeasured({ kind: 'decays', bands: decay.bands });
                } else {
                    setMeasured({ kind: 'waiting' });
                }
            } catch (error) {
                if (!controller.signal.aborted) {
                    logger.warn('Dutch Oven decay could not be measured', error);
                    setMeasured({ kind: 'failed' });
                }
            }
        }
        const timer = setTimeout(() => {
            void measure();
        }, DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [requested]);

    return measured;
}
