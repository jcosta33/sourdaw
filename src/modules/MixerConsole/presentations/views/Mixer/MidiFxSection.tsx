import { type ReactElement, useRef, useState } from 'react';

import { Power, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { updateMidiFxParam } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type MidiFx, type Track } from '../../../models/TrackViewTypes';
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

type MidiFxRowProps = {
    fx: MidiFx;
    index: number;
    labelPrefix: string;
    draftValues: Readonly<Record<string, number>>;
    onToggleBypass: (fxId: string, bypassed: boolean) => void;
    onRemove: (fxId: string) => void;
    onParamChange: (fxId: string, paramId: string, value: number, isTransient?: boolean) => void;
};

const MidiFxRowActions = ({
    fx,
    labelPrefix,
    onToggleBypass,
    onRemove,
}: Pick<MidiFxRowProps, 'fx' | 'labelPrefix' | 'onToggleBypass' | 'onRemove'>): ReactElement => (
    <>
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
                onToggleBypass(fx.id, !fx.bypassed);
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
                onRemove(fx.id);
            }}
        >
            <X className="size-2.5" />
        </Button>
    </>
);

const MidiFxRow = ({
    fx,
    index,
    labelPrefix,
    draftValues,
    onToggleBypass,
    onRemove,
    onParamChange,
}: MidiFxRowProps): ReactElement => (
    <Popover>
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
                        onToggleBypass(fx.id, !fx.bypassed);
                    }}
                    title={`${labelPrefix} — click to edit, double-click to ${fx.bypassed ? 'enable' : 'bypass'}`}
                >
                    <span className="text-[10px] text-accent-primary/80">♪ {fx.name}</span>
                </MixerInsetButton>
            </PopoverTrigger>
            <MidiFxRowActions fx={fx} labelPrefix={labelPrefix} onToggleBypass={onToggleBypass} onRemove={onRemove} />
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
                onParamChange={(paramId, value, isTransient) => onParamChange(fx.id, paramId, value, isTransient)}
            />
        </PopoverContent>
    </Popover>
);

type AddMidiFxControlsProps = {
    trackId: string;
    showAdd: boolean;
    onShowAddChange: (show: boolean) => void;
};

const AddMidiFxControls = ({ trackId, showAdd, onShowAddChange }: AddMidiFxControlsProps): ReactElement => {
    if (!showAdd) {
        return (
            <MixerInsetButton
                onClick={(event) => {
                    event.stopPropagation();
                    onShowAddChange(true);
                }}
            >
                <span className="text-[10px] text-muted-foreground/50">+ add fx</span>
            </MixerInsetButton>
        );
    }

    return (
        <Stack gap={0.5} className="mt-0.5">
            {MIDI_FX_TYPES.map((fx) => (
                <MixerInsetButton
                    key={fx.type}
                    onClick={(event) => {
                        event.stopPropagation();
                        void executeUserAppAction({
                            type: 'addMidiFx',
                            payload: { trackId, fxType: fx.type, name: fx.label },
                        });
                        onShowAddChange(false);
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
                    onShowAddChange(false);
                }}
            >
                cancel
            </Button>
        </Stack>
    );
};

type MidiFxParamCommitInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
    isTransient: boolean;
    commitTokensRef: { current: Record<string, number> };
    setDraftValues: (updater: (prev: Readonly<Record<string, number>>) => Readonly<Record<string, number>>) => void;
};

function dispatchMidiFxParamChange({
    trackId,
    fxId,
    paramId,
    value,
    isTransient,
    commitTokensRef,
    setDraftValues,
}: MidiFxParamCommitInput): void {
    const key = `${fxId}:${paramId}`;
    const token = (commitTokensRef.current[key] ?? 0) + 1;
    commitTokensRef.current[key] = token;
    setDraftValues((prev) => ({ ...prev, [key]: value }));
    if (isTransient) {
        updateMidiFxParam({ trackId, fxId, paramId, value, transient: true });
        return;
    }
    void executeUserAppAction({
        type: 'updateMidiFxParam',
        payload: { trackId, fxId, paramId, value },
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
}

export const MidiFxSection = ({ track }: MidiFxSectionProps): ReactElement | null => {
    const [showAdd, setShowAdd] = useState(false);
    const [draftValues, setDraftValues] = useState<Readonly<Record<string, number>>>({});
    const commitTokensRef = useRef<Record<string, number>>({});

    if (track.kind !== 'midi') {
        return null;
    }

    const handleParamChange = (fxId: string, paramId: string, value: number, isTransient = false): void => {
        dispatchMidiFxParamChange({
            trackId: track.id,
            fxId,
            paramId,
            value,
            isTransient,
            commitTokensRef,
            setDraftValues,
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
                        <MidiFxRow
                            key={fx.id}
                            fx={fx}
                            index={index}
                            labelPrefix={labelPrefix}
                            draftValues={draftValues}
                            onToggleBypass={handleToggleBypass}
                            onRemove={handleRemove}
                            onParamChange={handleParamChange}
                        />
                    );
                })}
            </Stack>
            <AddMidiFxControls trackId={track.id} showAdd={showAdd} onShowAddChange={setShowAdd} />
        </MixerSection>
    );
};
