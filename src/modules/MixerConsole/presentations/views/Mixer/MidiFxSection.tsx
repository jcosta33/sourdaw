import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Power, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { updateMidiFxParam } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { cn } from '#/utils/Styles/cn';
import { readTrackMidiFxCommittedValue } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type MidiFx, type Track } from '../../../models/TrackViewTypes';
import { MidiFxEditorContent } from '../../components/Mixer/MidiFxEditorContent';
import { MixerActionIconButton } from '../../components/Mixer/MixerActionIconButton';
import { MixerInsetButton } from '../../components/Mixer/MixerInsetButton';
import { MixerSection } from '../../components/Mixer/MixerSection';
import { MixerTextButton } from '../../components/Mixer/MixerTextButton';

type MidiFxSectionProps = {
    track: Track;
};

type TransientPreviewTarget = {
    trackId: string;
    fxId: string;
    paramId: string;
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

function findLiveMidiFx(trackId: string, fxId: string): MidiFx | undefined {
    const liveTrack = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (liveTrack?.kind !== 'midi') {
        return undefined;
    }
    return liveTrack.midiFx.find((candidate) => candidate.id === fxId);
}

function restoreEngineMidiFxParam(trackId: string, fxId: string, paramId: string, targetFx: MidiFx): void {
    const committedValue = readTrackMidiFxCommittedValue(targetFx, paramId);
    if (committedValue !== undefined) {
        updateMidiFxParam({ trackId, fxId, paramId, value: committedValue, transient: true });
    }
}

async function dispatchUserMidiFxAction(action: AppAction): Promise<void> {
    try {
        await executeUserAppAction(action);
    } catch (error) {
        logger.error(new Error(`Failed to execute MIDI FX action: ${action.type}`, { cause: error }));
    }
}

const MidiFxRowActions = ({
    fx,
    labelPrefix,
    onToggleBypass,
    onRemove,
}: Pick<MidiFxRowProps, 'fx' | 'labelPrefix' | 'onToggleBypass' | 'onRemove'>): ReactElement => (
    <>
        <MixerActionIconButton
            tone="toggle"
            active={!fx.bypassed}
            aria-label={fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`}
            aria-pressed={fx.bypassed}
            title={fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`}
            onClick={(event) => {
                event.stopPropagation();
                onToggleBypass(fx.id, !fx.bypassed);
            }}
        >
            <Power className="size-2.5" />
        </MixerActionIconButton>
        <MixerActionIconButton
            tone="destructive"
            aria-label={`Remove ${labelPrefix}`}
            title={`Remove ${labelPrefix}`}
            onClick={(event) => {
                event.stopPropagation();
                onRemove(fx.id);
            }}
        >
            <X className="size-2.5" />
        </MixerActionIconButton>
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
                        void dispatchUserMidiFxAction({
                            type: 'addMidiFx',
                            payload: { trackId, fxType: fx.type, name: fx.label },
                        });
                        onShowAddChange(false);
                    }}
                >
                    + {fx.label}
                </MixerInsetButton>
            ))}
            <MixerTextButton
                onClick={(event) => {
                    event.stopPropagation();
                    onShowAddChange(false);
                }}
            >
                cancel
            </MixerTextButton>
        </Stack>
    );
};

type MidiFxParamCommitInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
    isTransient: boolean;
    fallbackMidiFx: readonly MidiFx[];
    commitTokensRef: { current: Record<string, number> };
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    mountedRef: { current: boolean };
    setDraftValues: (updater: (prev: Readonly<Record<string, number>>) => Readonly<Record<string, number>>) => void;
};

type MidiFxParamSettlementInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
    draftKey: string;
    tokenKey: string;
    token: number;
    hadTransientPreview: boolean;
    fallbackMidiFx: readonly MidiFx[];
    commitTokensRef: { current: Record<string, number> };
    mountedRef: { current: boolean };
    setDraftValues: (updater: (prev: Readonly<Record<string, number>>) => Readonly<Record<string, number>>) => void;
};

function clearDraftKey(
    setDraftValues: (updater: (prev: Readonly<Record<string, number>>) => Readonly<Record<string, number>>) => void,
    draftKey: string
): void {
    setDraftValues((prev) => {
        if (!Object.hasOwn(prev, draftKey)) {
            return prev;
        }
        const next: Record<string, number> = structuredClone(prev);
        delete next[draftKey];
        return next;
    });
}

async function commitMidiFxParamChange({
    trackId,
    fxId,
    paramId,
    value,
    draftKey,
    tokenKey,
    token,
    hadTransientPreview,
    fallbackMidiFx,
    commitTokensRef,
    mountedRef,
    setDraftValues,
}: MidiFxParamSettlementInput): Promise<void> {
    let dispatchThrew = false;
    try {
        await executeUserAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId, fxId, paramId, value },
        });
    } catch (error) {
        dispatchThrew = true;
        logger.error(new Error('Failed to commit MIDI FX parameter change', { cause: error }));
    } finally {
        if (commitTokensRef.current[tokenKey] === token) {
            if (hadTransientPreview) {
                const liveFx = findLiveMidiFx(trackId, fxId);
                let fallbackFx: MidiFx | undefined;
                if (dispatchThrew) {
                    fallbackFx = fallbackMidiFx.find((candidate) => candidate.id === fxId);
                }
                const targetFx = liveFx ?? fallbackFx;
                const committedMatches = liveFx !== undefined && Object.is(liveFx.parameterValues[paramId], value);
                if (targetFx && (dispatchThrew || !committedMatches)) {
                    restoreEngineMidiFxParam(trackId, fxId, paramId, targetFx);
                }
            }
            if (mountedRef.current) {
                clearDraftKey(setDraftValues, draftKey);
            }
        }
    }
}

function dispatchMidiFxParamChange({
    trackId,
    fxId,
    paramId,
    value,
    isTransient,
    fallbackMidiFx,
    commitTokensRef,
    transientPreviewKeysRef,
    mountedRef,
    setDraftValues,
}: MidiFxParamCommitInput): void {
    const draftKey = `${fxId}:${paramId}`;
    const tokenKey = `${trackId}:${fxId}:${paramId}`;
    const token = (commitTokensRef.current[tokenKey] ?? 0) + 1;
    commitTokensRef.current[tokenKey] = token;
    setDraftValues((prev) => ({ ...prev, [draftKey]: value }));
    if (isTransient) {
        transientPreviewKeysRef.current[tokenKey] = { trackId, fxId, paramId };
        updateMidiFxParam({ trackId, fxId, paramId, value, transient: true });
        return;
    }
    const hadTransientPreview = Object.hasOwn(transientPreviewKeysRef.current, tokenKey);
    delete transientPreviewKeysRef.current[tokenKey];
    void commitMidiFxParamChange({
        trackId,
        fxId,
        paramId,
        value,
        draftKey,
        tokenKey,
        token,
        hadTransientPreview,
        fallbackMidiFx,
        commitTokensRef,
        mountedRef,
        setDraftValues,
    });
}

function cleanupDanglingTransientPreviews({
    transientPreviewKeysRef,
    commitTokensRef,
    latestTrackRef,
}: {
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    commitTokensRef: { current: Record<string, number> };
    latestTrackRef: { current: Track };
}): void {
    const dangling = Object.entries(transientPreviewKeysRef.current);
    transientPreviewKeysRef.current = {};
    for (const [tokenKey, preview] of dangling) {
        commitTokensRef.current[tokenKey] = (commitTokensRef.current[tokenKey] ?? 0) + 1;
        const liveFx = findLiveMidiFx(preview.trackId, preview.fxId);
        const fallbackTrack = latestTrackRef.current;
        let fallbackFx: MidiFx | undefined;
        if (fallbackTrack.kind === 'midi' && fallbackTrack.id === preview.trackId) {
            fallbackFx = fallbackTrack.midiFx.find((candidate) => candidate.id === preview.fxId);
        }
        const targetFx = liveFx ?? fallbackFx;
        if (targetFx) {
            restoreEngineMidiFxParam(preview.trackId, preview.fxId, preview.paramId, targetFx);
        }
    }
}

export const MidiFxSection = ({ track }: MidiFxSectionProps): ReactElement | null => {
    const [showAdd, setShowAdd] = useState(false);
    const [draftValues, setDraftValues] = useState<Readonly<Record<string, number>>>({});
    const commitTokensRef = useRef<Record<string, number>>({});
    const transientPreviewKeysRef = useRef<Record<string, TransientPreviewTarget>>({});
    const mountedRef = useRef(false);
    const latestTrackRef = useRef(track);
    latestTrackRef.current = track;

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            cleanupDanglingTransientPreviews({
                transientPreviewKeysRef,
                commitTokensRef,
                latestTrackRef,
            });
        };
    }, []);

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
            fallbackMidiFx: track.midiFx,
            commitTokensRef,
            transientPreviewKeysRef,
            mountedRef,
            setDraftValues,
        });
    };

    const handleToggleBypass = (fxId: string, bypassed: boolean): void => {
        void dispatchUserMidiFxAction({
            type: 'bypassMidiFx',
            payload: { trackId: track.id, fxId, bypassed },
        });
    };

    const handleRemove = (fxId: string): void => {
        void dispatchUserMidiFxAction({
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
