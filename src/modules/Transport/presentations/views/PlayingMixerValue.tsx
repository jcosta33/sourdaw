import { type ReactElement, useEffect, useId, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { transportStore } from '../../stores/transportStore';
import {
    readAppliedMixerAutomationValue,
    type MixerAutomationParameter,
} from '../../useCases/scheduling/applyAutomation/readAppliedMixerAutomationValue';

type PlayingMixerValueProps = {
    trackId: string;
    automationMode: Track['automationMode'];
    parameter: MixerAutomationParameter;
    baseValue: string;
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

function ActivePlayingMixerValue({
    trackId,
    parameter,
    baseValue,
}: Omit<PlayingMixerValueProps, 'automationMode'>): ReactElement | null {
    const id = useId();
    const [reading, setReading] = useState<string | null>(null);

    useEffect(() => {
        let lastRead: number | null = null;
        let previous: string | null = null;
        const sample = (time: DOMHighResTimeStamp): void => {
            if (lastRead !== null && time - lastRead < 1000 / 30) {
                return;
            }
            lastRead = time;

            const value = readAppliedMixerAutomationValue(trackId, parameter);
            const formatted = value === undefined ? null : formatPlayingValue(parameter, value);
            if (formatted !== previous) {
                previous = formatted;
                setReading(formatted);
            }
        };

        animationScheduler.register(`playing-mixer-${id}`, sample);
        return () => animationScheduler.unregister(`playing-mixer-${id}`);
    }, [id, parameter, trackId]);

    if (reading === null) {
        return null;
    }

    return (
        <span
            data-playing-mixer-value=""
            className="flex min-w-0 flex-wrap items-center justify-center gap-x-1 text-[10px] text-muted-foreground"
        >
            <span>
                Base {parameter} {baseValue}
            </span>
            <span>
                Playing{' '}
                <span role="group" aria-label={`Playing ${parameter}`} className="font-mono text-foreground">
                    {reading}
                </span>
            </span>
        </span>
    );
}

function CandidatePlayingMixerValue({
    trackId,
    parameter,
    baseValue,
}: Omit<PlayingMixerValueProps, 'automationMode'>): ReactElement | null {
    const hasLane = useStoreSelector(
        automationStore,
        (state) =>
            state?.lanes.some(
                (lane) => lane.trackId === trackId && lane.parameterId === parameter && lane.enabled !== false
            ) ?? false
    );
    if (!hasLane) {
        return null;
    }

    return (
        <ActivePlayingMixerValue
            key={`${trackId}-${parameter}`}
            trackId={trackId}
            parameter={parameter}
            baseValue={baseValue}
        />
    );
}

export function PlayingMixerValue({
    trackId,
    automationMode,
    parameter,
    baseValue,
}: PlayingMixerValueProps): ReactElement | null {
    const isPlaying = useStoreSelector(transportStore, (state) => state?.isPlaying ?? false);
    if (!isPlaying || automationMode !== 'read') {
        return null;
    }

    return (
        <CandidatePlayingMixerValue
            key={`${trackId}-${parameter}`}
            trackId={trackId}
            parameter={parameter}
            baseValue={baseValue}
        />
    );
}
