import { type ReactElement, useRef, useState } from 'react';

import { Power, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { updateMidiFxParam } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';
import { MidiFxEditorContent } from '../../components/Mixer/MidiFxEditorContent';
import { MixerInsetButton } from '../../components/Mixer/MixerInsetButton';
import { MixerSection } from '../../components/Mixer/MixerSection';

type MidiFxSectionProps = {
    track: Track;
};

const MIDI_FX_TYPES = [
    { label: 'Arpeggiator', type: 'arp' as const },
    { label: 'Velocity', type: 'velocity' as const },
    { label: 'Probability', type: 'probability' as const },
];

export const MidiFxSection = ({ track }: MidiFxSectionProps): ReactElement | null => {
    const [showAdd, setShowAdd] = useState(false);
    const [draftValues, setDraftValues] = useState<Readonly<Record<string, number>>>({});
    const commitTokensRef = useRef<Record<string, number>>({});

    if (track.kind !== 'midi') {
        return null;
    }

    const handleParamChange = (fxId: string, paramId: string, value: number, isTransient = false): void => {
        const key = `${fxId}:${paramId}`;
        if (isTransient) {
            commitTokensRef.current[key] = (commitTokensRef.current[key] ?? 0) + 1;
            setDraftValues((prev) => ({ ...prev, [key]: value }));
            updateMidiFxParam(track.id, fxId, paramId, value, { transient: true });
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
                const next = { ...prev };
                delete next[key];
                return next;
            });
        });
    };

    const handleToggleBypass = (fxId: string, bypassed: boolean): void => {
        void executeUserAppAction({
            type: 'bypassMidiFx',
            payload: { trackId: track.id, fxId, bypassed },
        });
    };

    const handleRemove = (fxId: string): void => {
        void executeUserAppAction({
            type: 'removeMidiFx',
            payload: { trackId: track.id, fxId },
        });
    };

    return (
        <MixerSection label="MIDI FX">
            <Stack
                gap={0.5}
                className="max-h-[80px] overflow-y-auto overflow-x-hidden scrollbar-thin scrollbar-thumb-white/10"
            >
                {track.midiFx.map((fx, index) => {
                    const hasDuplicateName = track.midiFx.filter((candidate) => candidate.name === fx.name).length > 1;
                    const labelPrefix = hasDuplicateName ? `${fx.name} ${index + 1}` : fx.name;
                    return (
                        <Popover key={fx.id}>
                            <Row align="center" gap={0.5} onClick={(event) => event.stopPropagation()}>
                                <PopoverTrigger asChild>
                                    <MixerInsetButton
                                        aria-label={labelPrefix}
                                        className={cn(
                                            'flex-1 min-w-0 truncate shadow-[inset_0_1px_2px_rgba(0,0,0,0.4)]',
                                            fx.bypassed ? 'opacity-40 line-through' : undefined
                                        )}
                                        tone="accent"
                                        onDoubleClick={(event) => {
                                            event.stopPropagation();
                                            handleToggleBypass(fx.id, !fx.bypassed);
                                        }}
                                        title={`${labelPrefix} — click to edit, double-click to ${fx.bypassed ? 'enable' : 'bypass'}`}
                                    >
                                        <span className="text-[10px] text-accent-primary/80">♪ {fx.name}</span>
                                    </MixerInsetButton>
                                </PopoverTrigger>
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    className={cn(
                                        'flex size-4 shrink-0 items-center justify-center rounded border border-border-hairline bg-surface-inset text-[9px] hover:bg-surface-raised',
                                        fx.bypassed ? 'text-muted-foreground/60' : 'text-state-success'
                                    )}
                                    aria-label={fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`}
                                    aria-pressed={fx.bypassed}
                                    title={fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        handleToggleBypass(fx.id, !fx.bypassed);
                                    }}
                                >
                                    <Power className="size-2.5" />
                                </Button>
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    className="flex size-4 shrink-0 items-center justify-center rounded border border-border-hairline bg-surface-inset text-[9px] text-muted-foreground hover:bg-destructive/80 hover:text-destructive-foreground"
                                    aria-label={`Remove ${labelPrefix}`}
                                    title={`Remove ${labelPrefix}`}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        handleRemove(fx.id);
                                    }}
                                >
                                    <X className="size-2.5" />
                                </Button>
                            </Row>
                            <PopoverContent
                                onClick={(event) => event.stopPropagation()}
                                aria-label={`${labelPrefix} parameters`}
                                className="w-auto"
                            >
                                <MidiFxEditorContent
                                    fx={fx}
                                    index={index}
                                    draftValues={draftValues}
                                    onParamChange={(paramId, value, isTransient) =>
                                        handleParamChange(fx.id, paramId, value, isTransient)
                                    }
                                />
                            </PopoverContent>
                        </Popover>
                    );
                })}
            </Stack>
            {showAdd ? (
                <Stack gap={0.5} className="mt-0.5">
                    {MIDI_FX_TYPES.map((fx) => (
                        <MixerInsetButton
                            key={fx.type}
                            onClick={(event) => {
                                event.stopPropagation();
                                void executeUserAppAction({
                                    type: 'addMidiFx',
                                    payload: { trackId: track.id, fxType: fx.type, name: fx.label },
                                });
                                setShowAdd(false);
                            }}
                        >
                            + {fx.label}
                        </MixerInsetButton>
                    ))}
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="w-full text-[10px] text-muted-foreground hover:text-foreground"
                        onClick={(event) => {
                            event.stopPropagation();
                            setShowAdd(false);
                        }}
                    >
                        cancel
                    </Button>
                </Stack>
            ) : (
                <MixerInsetButton
                    onClick={(event) => {
                        event.stopPropagation();
                        setShowAdd(true);
                    }}
                >
                    <span className="text-[10px] text-muted-foreground/50">+ add fx</span>
                </MixerInsetButton>
            )}
        </MixerSection>
    );
};
