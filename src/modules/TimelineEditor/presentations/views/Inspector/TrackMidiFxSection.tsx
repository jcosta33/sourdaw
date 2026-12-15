import { type ReactElement, useRef, useState } from 'react';

import { Power, Trash2, Settings2 } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { updateMidiFxParam } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { readTrackMidiFxParameter, TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type MidiFx, type Track } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';

type TrackMidiFxSectionProps = {
    track: Track;
};

type ParameterRange = { min: number; max: number; fallback: number };

function readDisplayValue(
    fx: MidiFx,
    paramId: string,
    range: ParameterRange,
    draftValues: Readonly<Record<string, number>>
): number {
    return draftValues[`${fx.id}:${paramId}`] ?? readTrackMidiFxParameter(fx, paramId, range);
}

export const TrackMidiFxSection = ({ track }: TrackMidiFxSectionProps): ReactElement | null => {
    const [draftValues, setDraftValues] = useState<Readonly<Record<string, number>>>({});
    const commitTokensRef = useRef<Record<string, number>>({});

    if (track.kind !== 'midi') {
        return null;
    }

    const midiFx = track.midiFx || [];

    const handleAddArp = (): void => {
        void executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'arp', name: 'Arpeggiator' },
        });
    };
    const handleAddVelocity = (): void => {
        void executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'velocity', name: 'Velocity' },
        });
    };
    const handleAddProbability = (): void => {
        void executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'probability', name: 'Probability' },
        });
    };

    const handleRemove = (fxId: string): void => {
        void executeUserAppAction({
            type: 'removeMidiFx',
            payload: { trackId: track.id, fxId },
        });
    };

    const handleToggleBypass = (fxId: string, current: boolean): void => {
        void executeUserAppAction({
            type: 'bypassMidiFx',
            payload: { trackId: track.id, fxId, bypassed: !current },
        });
    };

    const handleParamChange = (fxId: string, paramId: string, value: number, isTransient = false): void => {
        const key = `${fxId}:${paramId}`;
        if (isTransient) {
            commitTokensRef.current[key] = (commitTokensRef.current[key] ?? 0) + 1;
            setDraftValues((prev) => ({ ...prev, [key]: value }));
            updateMidiFxParam({ trackId: track.id, fxId, paramId, value, transient: true });
            return;
        }
        const token = (commitTokensRef.current[key] ?? 0) + 1;
        commitTokensRef.current[key] = token;
        setDraftValues((prev) => ({ ...prev, [key]: value }));
        void executeUserAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: track.id, fxId, paramId, value },
        }).finally(() => {
            if (commitTokensRef.current[key] !== token) {
                return;
            }
            setDraftValues((prev) => {
                if (!Object.hasOwn(prev, key)) {
                    return prev;
                }
                const next: Record<string, number> = structuredClone(prev);
                delete next[key];
                return next;
            });
        });
    };

    return (
        <div className="overflow-visible">
            <DawHeaderBand
                compact
                className="mb-2 rounded-sm"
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
                {midiFx.map((fx, index) => {
                    const hasDuplicateName = midiFx.filter((candidate) => candidate.name === fx.name).length > 1;
                    const labelPrefix = hasDuplicateName ? `${fx.name} ${index + 1}` : fx.name;
                    return (
                        <ChoiceCard
                            key={fx.id}
                            className={cn('flex flex-col gap-2 p-2', fx.bypassed ? 'opacity-50' : '')}
                        >
                            <Row justify="between" className="w-full">
                                <Row gap={1.5}>
                                    <Settings2 className="size-3 text-accent-primary" />
                                    <span className="text-xs font-semibold">{fx.name}</span>
                                </Row>
                                <Row gap={0.5}>
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="h-6 w-6"
                                        aria-label={fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`}
                                        aria-pressed={fx.bypassed}
                                        onClick={() => handleToggleBypass(fx.id, fx.bypassed)}
                                    >
                                        <Power
                                            className={cn('size-3', !fx.bypassed ? 'text-state-success' : undefined)}
                                        />
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="h-6 w-6"
                                        aria-label={`Remove ${labelPrefix}`}
                                        onClick={() => handleRemove(fx.id)}
                                    >
                                        <Trash2 className="size-3 text-muted-foreground" />
                                    </Button>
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
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.arp.rate.fallback}
                                                value={readDisplayValue(
                                                    fx,
                                                    'rate',
                                                    TRACK_MIDI_FX_PARAMETERS.arp.rate,
                                                    draftValues
                                                )}
                                                min={0.125}
                                                max={1.0}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'rate', value, isTransient)
                                                }
                                            />
                                            <MixerStripValue size="sm">Rate</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <DawCompactSelect
                                                aria-label={`${fx.name} ${index + 1} mode`}
                                                className="bg-surface-base text-[10px] rounded border border-border/50 px-1 outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70"
                                                value={readDisplayValue(
                                                    fx,
                                                    'mode',
                                                    TRACK_MIDI_FX_PARAMETERS.arp.mode,
                                                    draftValues
                                                )}
                                                onChange={(event) =>
                                                    handleParamChange(fx.id, 'mode', parseInt(event.target.value, 10))
                                                }
                                            >
                                                <option value={0}>Up</option>
                                                <option value={1}>Down</option>
                                                <option value={2}>UpDown</option>
                                                <option value={3}>Random</option>
                                            </DawCompactSelect>
                                            <MixerStripValue size="sm">Mode</MixerStripValue>
                                        </Stack>
                                    </>
                                ) : null}
                                {fx.type === 'velocity' ? (
                                    <>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} scale`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.velocity.scale.fallback}
                                                value={readDisplayValue(
                                                    fx,
                                                    'scale',
                                                    TRACK_MIDI_FX_PARAMETERS.velocity.scale,
                                                    draftValues
                                                )}
                                                min={0.1}
                                                max={2.0}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'scale', value, isTransient)
                                                }
                                            />
                                            <MixerStripValue size="sm">Scale</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} offset`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.velocity.offset.fallback}
                                                value={readDisplayValue(
                                                    fx,
                                                    'offset',
                                                    TRACK_MIDI_FX_PARAMETERS.velocity.offset,
                                                    draftValues
                                                )}
                                                min={-64}
                                                max={64}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'offset', value, isTransient)
                                                }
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
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.probability.chance.fallback}
                                                value={readDisplayValue(
                                                    fx,
                                                    'chance',
                                                    TRACK_MIDI_FX_PARAMETERS.probability.chance,
                                                    draftValues
                                                )}
                                                min={0}
                                                max={100}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'chance', value, isTransient)
                                                }
                                            />
                                            <MixerStripValue size="sm">Chance</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} seed`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.probability.seed.fallback}
                                                value={readDisplayValue(
                                                    fx,
                                                    'seed',
                                                    TRACK_MIDI_FX_PARAMETERS.probability.seed,
                                                    draftValues
                                                )}
                                                min={1}
                                                max={65535}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'seed', value, isTransient)
                                                }
                                            />
                                            <MixerStripValue size="sm">Seed</MixerStripValue>
                                        </Stack>
                                    </>
                                ) : null}
                            </Row>
                        </ChoiceCard>
                    );
                })}
            </Stack>
        </div>
    );
};
