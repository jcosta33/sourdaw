/**
 * Oscillator waveform choice with a waveform preview.
 */
import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { OscillatorWaveform } from '#/components/daw/visualizers/OscillatorWaveform';
import { Row, Stack } from '#/components/layout';

import { WAVEFORM_NAMES } from '../../models/FermenterPatch';

const WAVEFORM_KEYS = ['sine', 'sawtooth', 'square', 'triangle'] as const;

type OscillatorSectionProps = {
    engine: number;
    waveform: number;
    onWaveformChange: (wf: number) => void;
};

export const OscillatorSection = ({ engine, waveform, onWaveformChange }: OscillatorSectionProps): ReactElement => {
    const wfKey = WAVEFORM_KEYS[waveform] ?? 'sawtooth';
    const showPW = engine === 1 && waveform === 2;

    return (
        <Stack gap={2} className="w-full min-w-0 max-w-[300px]">
            {/* Waveform selector */}
            <Row role="group" aria-label="Oscillator waveform" align="stretch" wrap gap={0.5}>
                {WAVEFORM_NAMES.map((name, i) => (
                    <DawPluginChip
                        key={name}
                        active={waveform === i}
                        tone="lavender"
                        size="xs"
                        shape="soft"
                        onClick={() => onWaveformChange(i)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>

            {engine === 0 || engine === 1 ? (
                <div>
                    <div className="text-xs text-muted-foreground">
                        {showPW ? 'Patch waveform model · pulse width not shown' : 'Patch waveform model'}
                    </div>
                    <div className="overflow-clip rounded-md border border-border/20 bg-black/20 [&>canvas]:max-w-full">
                        <OscillatorWaveform
                            waveform={wfKey}
                            osc2Waveform={wfKey}
                            osc2Mix={0}
                            detune={0}
                            width={290}
                            height={52}
                        />
                    </div>
                </div>
            ) : (
                <div className="text-xs text-muted-foreground">
                    Stored patch waveform setting · model available for Wavetable and Analog
                </div>
            )}
        </Stack>
    );
};
