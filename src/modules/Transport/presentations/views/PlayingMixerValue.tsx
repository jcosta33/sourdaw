import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { type Track } from '#/modules/Arrangement/stores';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { transportStore } from '../../stores/transportStore';
import { type MixerAutomationParameter } from '../../useCases/scheduling/applyAutomation/appliedMixerValues';
import { readAppliedMixerAutomationValue } from '../../useCases/scheduling/applyAutomation/readAppliedMixerAutomationValue';

type PlayingMixerValueProps = {
    trackId: string;
    automationMode: Track['automationMode'];
    parameter: MixerAutomationParameter;
};

type Reading = {
    trackId: string;
    parameter: MixerAutomationParameter;
    value: number;
};

function formatPlayingValue(parameter: MixerAutomationParameter, value: number): string {
    if (parameter === 'gain') {
        return `${formatGainDb(value)} dB`;
    }
    if (value === 0) {
        return 'C';
    }
    if (value > 0) {
        return `R${Math.round(value)}`;
    }
    return `L${Math.abs(Math.round(value))}`;
}

export function PlayingMixerValue({
    trackId,
    automationMode,
    parameter,
}: PlayingMixerValueProps): ReactElement | null {
    const id = useId();
    const isPlaying = useStoreSelector(transportStore, (state) => state?.isPlaying ?? false);
    const [reading, setReading] = useState<Reading | null>(null);
    const lastReading = useRef<Reading | null>(null);

    useEffect(() => {
        if (!isPlaying || automationMode !== 'read') {
            lastReading.current = null;
            setReading(null);
            return undefined;
        }

        let lastRead: number | null = null;
        const sample = (time: DOMHighResTimeStamp): void => {
            if (lastRead !== null && time - lastRead < 1000 / 30) {
                return;
            }
            lastRead = time;

            const value = readAppliedMixerAutomationValue(trackId, parameter);
            const previous = lastReading.current;
            if (value === undefined) {
                if (previous !== null) {
                    lastReading.current = null;
                    setReading(null);
                }
                return;
            }
            if (previous?.trackId === trackId && previous.parameter === parameter && previous.value === value) {
                return;
            }

            const next = { trackId, parameter, value };
            lastReading.current = next;
            setReading(next);
        };

        animationScheduler.register(`playing-mixer-${id}`, sample);
        return () => animationScheduler.unregister(`playing-mixer-${id}`);
    }, [automationMode, id, isPlaying, parameter, trackId]);

    if (
        !isPlaying ||
        automationMode !== 'read' ||
        !reading ||
        reading.trackId !== trackId ||
        reading.parameter !== parameter
    ) {
        return null;
    }

    return (
        <span className="flex flex-wrap items-center gap-x-1 text-[10px] text-muted-foreground">
            <span>Base</span>
            <span>
                Playing{' '}
                <span role="group" aria-label={`Playing ${parameter}`} className="font-mono text-foreground">
                    {formatPlayingValue(parameter, reading.value)}
                </span>
            </span>
        </span>
    );
}
