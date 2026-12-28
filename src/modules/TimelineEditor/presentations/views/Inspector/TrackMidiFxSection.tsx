import { type ReactElement, useId } from 'react';

import { Power, Trash2, Settings2 } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { addMidiFx, removeMidiFx, bypassMidiFx, updateMidiFxParam } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';
import { readTrackMidiFxParameter, TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type Track } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';

type TrackMidiFxSectionProps = {
    track: Track;
};

export const TrackMidiFxSection = ({ track }: TrackMidiFxSectionProps): ReactElement | null => {
    const sectionId = useId();

    if (track.kind !== 'midi') {
        return null;
    }

    const midiFx = track.midiFx || [];

    const handleAddArp = () => addMidiFx(track.id, 'arp', 'Arpeggiator');
    const handleAddVelocity = () => addMidiFx(track.id, 'velocity', 'Velocity');
    const handleAddProbability = () => addMidiFx(track.id, 'probability', 'Probability');

    const handleRemove = (fxId: string) => {
        removeMidiFx(track.id, fxId);
    };

    const handleToggleBypass = (fxId: string, current: boolean) => {
        bypassMidiFx(track.id, fxId, !current);
    };

    const handleParamChange = (fxId: string, paramId: string, value: number) => {
        updateMidiFxParam(track.id, fxId, paramId, value);
    };

    return (
        <div className="overflow-visible">
            <DawHeaderBand
                compact
                placement="inPanel"
                title="MIDI FX"
                actions={
                    <Row align="stretch" gap={1}>
                        <Button variant="ghost" size="xs" className="h-6 px-1.5 text-[9px]" onClick={handleAddArp}>
                            + ARP
                        </Button>
                        <Button variant="ghost" size="xs" className="h-6 px-1.5 text-[9px]" onClick={handleAddVelocity}>
                            + VEL
                        </Button>
                        <Button
                            variant="ghost"
                            size="xs"
                            className="h-6 px-1.5 text-[9px]"
                            onClick={handleAddProbability}
                        >
                            + PROB
                        </Button>
                    </Row>
                }
            />
            <Stack gap={2}>
                {midiFx.map((fx, index) => (
                    <ChoiceCard key={fx.id} className={cn('flex flex-col gap-2 p-2', fx.bypassed ? 'opacity-50' : '')}>
                        <Row justify="between" className="w-full">
                            <Row gap={1.5}>
                                <Settings2 className="size-3 text-accent-primary" />
                                <span className="text-xs font-semibold">{fx.name}</span>
                            </Row>
                            <Row gap={0.5}>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="ghost"
                                            size="icon-xs"
                                            className="h-6 w-6"
                                            aria-label={`Bypass ${fx.name} ${index + 1}`}
                                            aria-pressed={fx.bypassed}
                                            onClick={() => handleToggleBypass(fx.id, fx.bypassed)}
                                        >
                                            <Power className={cn('size-3', !fx.bypassed && 'text-state-success')} />
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent side="top">
                                        Bypass {fx.name} {index + 1}
                                    </TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="ghost"
                                            size="icon-xs"
                                            className="h-6 w-6"
                                            aria-label={`Remove ${fx.name} ${index + 1}`}
                                            onClick={() => handleRemove(fx.id)}
                                        >
                                            <Trash2 className="size-3 text-muted-foreground" />
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent side="top">
                                        Remove {fx.name} {index + 1}
                                    </TooltipContent>
                                </Tooltip>
                            </Row>
                        </Row>

                        {/* Parameter Controls */}
                        <Row align="stretch" wrap gap={4} className="px-1 py-1">
                            {fx.type === 'arp' ? (
                                <>
                                    <Stack align="center" gap={1}>
                                        <RotaryKnob
                                            aria-label={`${fx.name} ${index + 1} rate`}
                                            size="sm"
                                            value={fx.parameterValues.rate || 0.25}
                                            min={0.125}
                                            max={1.0}
                                            onChange={(value) => handleParamChange(fx.id, 'rate', value)}
                                        />
                                        <MixerStripValue size="sm">Rate</MixerStripValue>
                                    </Stack>
                                    <Stack align="center" gap={1}>
                                        <DawCompactSelect
                                            id={`${sectionId}-${index}-mode`}
                                            aria-label={`${fx.name} ${index + 1} mode`}
                                            className="text-[10px] outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                                            value={fx.parameterValues.mode || 0}
                                            onChange={(event) =>
                                                handleParamChange(fx.id, 'mode', parseInt(event.target.value))
                                            }
                                        >
                                            <option value={0}>Up</option>
                                            <option value={1}>Down</option>
                                            <option value={2}>UpDown</option>
                                            <option value={3}>Random</option>
                                        </DawCompactSelect>
                                        <label
                                            className="mt-1 font-mono text-[11px] leading-[13.5px] text-text-secondary"
                                            htmlFor={`${sectionId}-${index}-mode`}
                                        >
                                            Mode
                                        </label>
                                    </Stack>
                                </>
                            ) : null}
                            {fx.type === 'velocity' ? (
                                <>
                                    <Stack align="center" gap={1}>
                                        <RotaryKnob
                                            aria-label={`${fx.name} ${index + 1} scale`}
                                            size="sm"
                                            value={fx.parameterValues.scale || 1.0}
                                            min={0.1}
                                            max={2.0}
                                            onChange={(value) => handleParamChange(fx.id, 'scale', value)}
                                        />
                                        <MixerStripValue size="sm">Scale</MixerStripValue>
                                    </Stack>
                                    <Stack align="center" gap={1}>
                                        <RotaryKnob
                                            aria-label={`${fx.name} ${index + 1} offset`}
                                            size="sm"
                                            value={fx.parameterValues.offset || 0}
                                            min={-64}
                                            max={64}
                                            onChange={(value) => handleParamChange(fx.id, 'offset', value)}
                                        />
                                        <MixerStripValue size="sm">Offset</MixerStripValue>
                                    </Stack>
                                </>
                            ) : null}
                            {fx.type === 'probability' ? (
                                <>
                                    <Stack align="center" gap={1}>
                                        <RotaryKnob
                                            aria-label={`${fx.name} ${index + 1} chance`}
                                            size="sm"
                                            value={fx.parameterValues.chance ?? 100}
                                            min={0}
                                            max={100}
                                            onChange={(value) => handleParamChange(fx.id, 'chance', value)}
                                        />
                                        <MixerStripValue size="sm">Chance</MixerStripValue>
                                    </Stack>
                                    <Stack align="center" gap={1}>
                                        <RotaryKnob
                                            aria-label={`${fx.name} ${index + 1} seed`}
                                            size="sm"
                                            value={readTrackMidiFxParameter(
                                                fx,
                                                'seed',
                                                TRACK_MIDI_FX_PARAMETERS.probability.seed
                                            )}
                                            min={1}
                                            max={65535}
                                            onChange={(value) => handleParamChange(fx.id, 'seed', value)}
                                        />
                                        <MixerStripValue size="sm">Seed</MixerStripValue>
                                    </Stack>
                                </>
                            ) : null}
                        </Row>
                    </ChoiceCard>
                ))}
            </Stack>
        </div>
    );
};
