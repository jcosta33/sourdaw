import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { readMidiFxDisplayValue, TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type MidiFx } from '../../../models/TrackViewTypes';

type MidiFxEditorContentProps = {
    fx: MidiFx;
    index: number;
    draftValues: Readonly<Record<string, number>>;
    onParamChange: (paramId: string, value: number, isTransient?: boolean) => void;
};

const ArpMidiFxEditor = ({ fx, index, draftValues, onParamChange }: MidiFxEditorContentProps): ReactElement => {
    const rate = readMidiFxDisplayValue(fx, 'rate', TRACK_MIDI_FX_PARAMETERS.arp.rate, draftValues);
    const mode = readMidiFxDisplayValue(fx, 'mode', TRACK_MIDI_FX_PARAMETERS.arp.mode, draftValues);
    return (
        <Row align="center" gap={3}>
            <Stack align="center" gap={0.5}>
                <RotaryKnob
                    aria-label={`${fx.name} ${index + 1} rate`}
                    size="sm"
                    value={rate}
                    min={0.125}
                    max={1}
                    step={0.125}
                    fineStep={0.025}
                    defaultValue={0.25}
                    onChange={(value, isTransient) => onParamChange('rate', value, isTransient)}
                />
                <MixerStripValue size="sm">Rate {rate}</MixerStripValue>
            </Stack>
            <Stack align="center" gap={0.5}>
                <DawCompactSelect
                    aria-label={`${fx.name} ${index + 1} mode`}
                    size="micro"
                    value={mode}
                    onChange={(event) => onParamChange('mode', Number(event.target.value))}
                >
                    <option value={0}>Up</option>
                    <option value={1}>Down</option>
                    <option value={2}>UpDown</option>
                    <option value={3}>Random</option>
                </DawCompactSelect>
                <MixerStripValue size="sm">Mode</MixerStripValue>
            </Stack>
        </Row>
    );
};

const VelocityMidiFxEditor = ({ fx, index, draftValues, onParamChange }: MidiFxEditorContentProps): ReactElement => {
    const scale = readMidiFxDisplayValue(fx, 'scale', TRACK_MIDI_FX_PARAMETERS.velocity.scale, draftValues);
    const offset = readMidiFxDisplayValue(fx, 'offset', TRACK_MIDI_FX_PARAMETERS.velocity.offset, draftValues);
    return (
        <Row align="center" gap={3}>
            <Stack align="center" gap={0.5}>
                <RotaryKnob
                    aria-label={`${fx.name} ${index + 1} scale`}
                    size="sm"
                    value={scale}
                    min={0.1}
                    max={2}
                    step={0.05}
                    fineStep={0.01}
                    defaultValue={1}
                    onChange={(value, isTransient) => onParamChange('scale', value, isTransient)}
                />
                <MixerStripValue size="sm">{scale.toFixed(2)}x</MixerStripValue>
            </Stack>
            <Stack align="center" gap={0.5}>
                <RotaryKnob
                    aria-label={`${fx.name} ${index + 1} offset`}
                    size="sm"
                    value={offset}
                    min={-64}
                    max={64}
                    step={1}
                    fineStep={1}
                    defaultValue={0}
                    bipolar
                    onChange={(value, isTransient) => onParamChange('offset', value, isTransient)}
                />
                <MixerStripValue size="sm">{offset > 0 ? `+${offset}` : String(offset)}</MixerStripValue>
            </Stack>
        </Row>
    );
};

const ProbabilityMidiFxEditor = ({ fx, index, draftValues, onParamChange }: MidiFxEditorContentProps): ReactElement => {
    const chance = readMidiFxDisplayValue(fx, 'chance', TRACK_MIDI_FX_PARAMETERS.probability.chance, draftValues);
    const seed = readMidiFxDisplayValue(fx, 'seed', TRACK_MIDI_FX_PARAMETERS.probability.seed, draftValues);
    return (
        <Row align="center" gap={3}>
            <Stack align="center" gap={0.5}>
                <RotaryKnob
                    aria-label={`${fx.name} ${index + 1} chance`}
                    size="sm"
                    value={chance}
                    min={0}
                    max={100}
                    step={1}
                    fineStep={1}
                    defaultValue={100}
                    onChange={(value, isTransient) => onParamChange('chance', value, isTransient)}
                />
                <MixerStripValue size="sm">{Math.round(chance)}%</MixerStripValue>
            </Stack>
            <Stack align="center" gap={0.5}>
                <RotaryKnob
                    aria-label={`${fx.name} ${index + 1} seed`}
                    size="sm"
                    value={seed}
                    min={1}
                    max={65535}
                    step={1}
                    fineStep={1}
                    defaultValue={12345}
                    onChange={(value, isTransient) => onParamChange('seed', value, isTransient)}
                />
                <MixerStripValue size="sm">{Math.round(seed)}</MixerStripValue>
            </Stack>
        </Row>
    );
};

export const MidiFxEditorContent = ({
    fx,
    index,
    draftValues,
    onParamChange,
}: MidiFxEditorContentProps): ReactElement => {
    if (fx.type === 'arp') {
        return <ArpMidiFxEditor fx={fx} index={index} draftValues={draftValues} onParamChange={onParamChange} />;
    }
    if (fx.type === 'velocity') {
        return <VelocityMidiFxEditor fx={fx} index={index} draftValues={draftValues} onParamChange={onParamChange} />;
    }
    return <ProbabilityMidiFxEditor fx={fx} index={index} draftValues={draftValues} onParamChange={onParamChange} />;
};
