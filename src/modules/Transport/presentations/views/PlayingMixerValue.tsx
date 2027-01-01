import { type ComponentProps, type ReactElement } from 'react';

import { PlayingMixerReading } from './PlayingMixerReading';

type PlayingMixerValueProps = Omit<ComponentProps<typeof PlayingMixerReading>, 'children'> & {
    baseValue: string;
};

function withUnit(parameter: PlayingMixerValueProps['parameter'], reading: string): string {
    if (parameter === 'gain') {
        return `${reading} dB`;
    }
    return reading;
}

export function PlayingMixerValue({
    trackId,
    automationMode,
    parameter,
    baseValue,
}: PlayingMixerValueProps): ReactElement {
    return (
        <PlayingMixerReading trackId={trackId} automationMode={automationMode} parameter={parameter}>
            {(reading) => {
                if (reading === null) {
                    return null;
                }

                return (
                    <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-1 text-[10px] text-muted-foreground">
                        <span>
                            Base {parameter} {baseValue}
                        </span>
                        <span>
                            Playing{' '}
                            <span
                                role="group"
                                aria-label={`Playing ${parameter}`}
                                className="font-mono text-foreground"
                            >
                                {withUnit(parameter, reading.text)}
                            </span>
                        </span>
                    </span>
                );
            }}
        </PlayingMixerReading>
    );
}
