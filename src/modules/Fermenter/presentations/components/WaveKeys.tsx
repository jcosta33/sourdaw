/**
 * The four wave shape keys in the corner of the oscillator picture, each drawn as its shape.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { usesWaveShape } from '../../models/FermenterOscillatorShape';
import { WAVEFORM_NAMES } from '../../models/FermenterPatch';

/** One path for each of `WAVEFORM_NAMES`, on a 20 by 12 field. */
const WAVE_PATHS = [
    'M1 6C4-2 7-2 10 6S16 14 19 6',
    'M1 11 10 1v10l9-10v10',
    'M1 11V1h9v10h9V1',
    'M1 11 6 1l5 10 5-10 3 6',
];

const UNUSED_SHAPE_REASON = 'Only Wavetable and Analog use the wave shape.';

type WaveKeysProps = {
    engine: number;
    waveform: number;
    onChoose: (waveform: number) => void;
};

export const WaveKeys = ({ engine, waveform, onChoose }: WaveKeysProps): ReactElement => {
    const reason = usesWaveShape(engine) ? null : UNUSED_SHAPE_REASON;

    return (
        // The picture's ground under the keys, so that no line runs through a drawn shape.
        <div className="rounded-sm bg-screen">
            <DawKeySlot size="panel" role="group" aria-label="Oscillator waveform">
                {WAVEFORM_NAMES.map((name, index) => (
                    <DeviceControlReason key={name} reason={reason}>
                        {(reasonId) => (
                            // The reason's wrapper is what the key slot holds, so the slot's key corner is passed on.
                            <div className="flex *:flex-auto *:rounded-[3px]">
                                <Button
                                    type="button"
                                    variant="segment"
                                    size="panel-segment"
                                    className="w-[38px] px-0"
                                    aria-pressed={waveform === index}
                                    aria-describedby={reasonId}
                                    onClick={() => onChoose(index)}
                                >
                                    <svg
                                        aria-hidden="true"
                                        viewBox="0 0 20 12"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth={1.6}
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        className={cn('h-3 w-5', reason !== null && 'opacity-45')}
                                    >
                                        <path d={WAVE_PATHS[index]} />
                                    </svg>
                                    <span className="sr-only">{name}</span>
                                </Button>
                            </div>
                        )}
                    </DeviceControlReason>
                ))}
            </DawKeySlot>
        </div>
    );
};
