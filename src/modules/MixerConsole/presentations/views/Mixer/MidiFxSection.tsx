import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Power, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { previewMidiFxParam } from '#/modules/Arrangement/useCases';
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
    fallbackFx: MidiFx | undefined;
};

type DraftState = {
    trackId: string;
    values: Readonly<Record<string, number>>;
};

const EMPTY_DRAFTS: Readonly<Record<string, number>> = {};

const MIDI_FX_TYPES = [
    { label: 'Arpeggiator', type: 'arp' as const },
    { label: 'Velocity', type: 'velocity' as const },
    { label: 'Probability', type: 'probability' as const },
];

type MidiFxRowProps = {
    trackId: string;
    fx: MidiFx;
    index: number;
    labelPrefix: string;
    draftValues: Readonly<Record<string, number>>;
    onToggleBypass: (fxId: string, bypassed: boolean) => void;
    onRemove: (fxId: string) => void;
    onParamChange: (fxId: string, paramId: string, value: number, isTransient?: boolean) => void;
    onParamCancel: (fxId: string, paramId: string) => void;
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
        previewMidiFxParam({ trackId, fxId, paramId, value: committedValue });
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
    trackId,
    fx,
    index,
    labelPrefix,
    draftValues,
    onToggleBypass,
    onRemove,
    onParamChange,
    onParamCancel,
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
                trackId={trackId}
                fx={fx}
                index={index}
                draftValues={draftValues}
                onParamChange={(paramId, value, isTransient) => onParamChange(fx.id, paramId, value, isTransient)}
                onParamCancel={(paramId) => onParamCancel(fx.id, paramId)}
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
    setDraftState: (updater: (prev: DraftState) => DraftState) => void;
};

type MidiFxParamSettlementInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
    draftKey: string;
    tokenKey: string;
    token: number;
    fallbackMidiFx: readonly MidiFx[];
    commitTokensRef: { current: Record<string, number> };
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    mountedRef: { current: boolean };
    setDraftState: (updater: (prev: DraftState) => DraftState) => void;
};

type MidiFxParamCancelInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    commitTokensRef: { current: Record<string, number> };
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    mountedRef: { current: boolean };
    setDraftState: (updater: (prev: DraftState) => DraftState) => void;
};

function clearDraftKey(
    setDraftState: (updater: (prev: DraftState) => DraftState) => void,
    trackId: string,
    draftKey: string
): void {
    setDraftState((prev) => {
        if (prev.trackId !== trackId || !Object.hasOwn(prev.values, draftKey)) {
            return prev;
        }
        const nextValues: Record<string, number> = structuredClone(prev.values);
        delete nextValues[draftKey];
        return { trackId: prev.trackId, values: nextValues };
    });
}

function clearTrackDrafts(setDraftState: (updater: (prev: DraftState) => DraftState) => void, trackId: string): void {
    setDraftState((prev) => {
        if (prev.trackId !== trackId || Object.keys(prev.values).length === 0) {
            return prev;
        }
        return { trackId, values: EMPTY_DRAFTS };
    });
}

function resolveCommitTargetFx({
    trackId,
    fxId,
    dispatchThrew,
    fallbackMidiFx,
    pendingPreview,
}: {
    trackId: string;
    fxId: string;
    dispatchThrew: boolean;
    fallbackMidiFx: readonly MidiFx[];
    pendingPreview: TransientPreviewTarget;
}): { liveFx: MidiFx | undefined; targetFx: MidiFx | undefined } {
    const liveFx = findLiveMidiFx(trackId, fxId);
    if (liveFx) {
        return { liveFx, targetFx: liveFx };
    }
    if (!dispatchThrew) {
        return { liveFx: undefined, targetFx: undefined };
    }
    return {
        liveFx: undefined,
        targetFx: fallbackMidiFx.find((candidate) => candidate.id === fxId) ?? pendingPreview.fallbackFx,
    };
}

async function commitMidiFxParamChange({
    trackId,
    fxId,
    paramId,
    value,
    draftKey,
    tokenKey,
    token,
    fallbackMidiFx,
    commitTokensRef,
    transientPreviewKeysRef,
    mountedRef,
    setDraftState,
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
            const pendingPreview = transientPreviewKeysRef.current[tokenKey];
            if (pendingPreview !== undefined) {
                delete transientPreviewKeysRef.current[tokenKey];
                const { liveFx, targetFx } = resolveCommitTargetFx({
                    trackId,
                    fxId,
                    dispatchThrew,
                    fallbackMidiFx,
                    pendingPreview,
                });
                const committedMatches = liveFx !== undefined && Object.is(liveFx.parameterValues[paramId], value);
                if (targetFx && (dispatchThrew || !committedMatches)) {
                    restoreEngineMidiFxParam(trackId, fxId, paramId, targetFx);
                }
            }
            if (mountedRef.current) {
                clearDraftKey(setDraftState, trackId, draftKey);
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
    setDraftState,
}: MidiFxParamCommitInput): void {
    const draftKey = `${fxId}:${paramId}`;
    const tokenKey = `${trackId}:${fxId}:${paramId}`;
    const token = (commitTokensRef.current[tokenKey] ?? 0) + 1;
    commitTokensRef.current[tokenKey] = token;
    setDraftState((prev) => {
        const baseValues = prev.trackId === trackId ? prev.values : EMPTY_DRAFTS;
        return { trackId, values: { ...baseValues, [draftKey]: value } };
    });
    if (isTransient) {
        const fallbackFx = fallbackMidiFx.find((candidate) => candidate.id === fxId);
        transientPreviewKeysRef.current[tokenKey] = { trackId, fxId, paramId, fallbackFx };
        previewMidiFxParam({ trackId, fxId, paramId, value });
        return;
    }
    void commitMidiFxParamChange({
        trackId,
        fxId,
        paramId,
        value,
        draftKey,
        tokenKey,
        token,
        fallbackMidiFx,
        commitTokensRef,
        transientPreviewKeysRef,
        mountedRef,
        setDraftState,
    });
}

function cancelMidiFxParamGesture({
    trackId,
    fxId,
    paramId,
    commitTokensRef,
    transientPreviewKeysRef,
    mountedRef,
    setDraftState,
}: MidiFxParamCancelInput): void {
    const draftKey = `${fxId}:${paramId}`;
    const tokenKey = `${trackId}:${fxId}:${paramId}`;
    if (Object.hasOwn(transientPreviewKeysRef.current, tokenKey)) {
        const preview = transientPreviewKeysRef.current[tokenKey];
        delete transientPreviewKeysRef.current[tokenKey];
        commitTokensRef.current[tokenKey] = (commitTokensRef.current[tokenKey] ?? 0) + 1;
        const targetFx = findLiveMidiFx(trackId, fxId) ?? preview?.fallbackFx;
        if (targetFx) {
            restoreEngineMidiFxParam(trackId, fxId, paramId, targetFx);
        }
    }
    if (mountedRef.current) {
        clearDraftKey(setDraftState, trackId, draftKey);
    }
}

function cleanupDanglingTransientPreviews({
    transientPreviewKeysRef,
    commitTokensRef,
}: {
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    commitTokensRef: { current: Record<string, number> };
}): void {
    const dangling = Object.entries(transientPreviewKeysRef.current);
    transientPreviewKeysRef.current = {};
    for (const [tokenKey, preview] of dangling) {
        commitTokensRef.current[tokenKey] = (commitTokensRef.current[tokenKey] ?? 0) + 1;
        const targetFx = findLiveMidiFx(preview.trackId, preview.fxId) ?? preview.fallbackFx;
        if (targetFx) {
            restoreEngineMidiFxParam(preview.trackId, preview.fxId, preview.paramId, targetFx);
        }
    }
}

type MidiFxRowListProps = {
    trackId: string;
    midiFx: readonly MidiFx[];
    draftValues: Readonly<Record<string, number>>;
    onToggleBypass: (fxId: string, bypassed: boolean) => void;
    onRemove: (fxId: string) => void;
    onParamChange: (fxId: string, paramId: string, value: number, isTransient?: boolean) => void;
    onParamCancel: (fxId: string, paramId: string) => void;
};

const MidiFxRowList = ({
    trackId,
    midiFx,
    draftValues,
    onToggleBypass,
    onRemove,
    onParamChange,
    onParamCancel,
}: MidiFxRowListProps): ReactElement => (
    <Stack gap={0.5} className="max-h-[80px] overflow-y-auto overflow-x-hidden scrollbar-thin scrollbar-thumb-white/10">
        {midiFx.map((fx, index) => {
            const hasDuplicateName = midiFx.filter((candidate) => candidate.name === fx.name).length > 1;
            const labelPrefix = hasDuplicateName ? `${fx.name} ${index + 1}` : fx.name;
            return (
                <MidiFxRow
                    key={fx.id}
                    trackId={trackId}
                    fx={fx}
                    index={index}
                    labelPrefix={labelPrefix}
                    draftValues={draftValues}
                    onToggleBypass={onToggleBypass}
                    onRemove={onRemove}
                    onParamChange={onParamChange}
                    onParamCancel={onParamCancel}
                />
            );
        })}
    </Stack>
);

export const MidiFxSection = ({ track }: MidiFxSectionProps): ReactElement | null => {
    const [showAdd, setShowAdd] = useState(false);
    const [draftState, setDraftState] = useState<DraftState>({ trackId: track.id, values: EMPTY_DRAFTS });
    const commitTokensRef = useRef<Record<string, number>>({});
    const transientPreviewKeysRef = useRef<Record<string, TransientPreviewTarget>>({});
    const mountedRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        return () => {
            cleanupDanglingTransientPreviews({ transientPreviewKeysRef, commitTokensRef });
            if (mountedRef.current) {
                clearTrackDrafts(setDraftState, track.id);
            }
        };
    }, [track.id]);

    if (track.kind !== 'midi') {
        return null;
    }

    const draftValues = draftState.trackId === track.id ? draftState.values : EMPTY_DRAFTS;

    const handleParamChange = (fxId: string, paramId: string, value: number, isTransient = false): void => {
        if (!mountedRef.current) {
            return;
        }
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
            setDraftState,
        });
    };

    const handleParamCancel = (fxId: string, paramId: string): void => {
        cancelMidiFxParamGesture({
            trackId: track.id,
            fxId,
            paramId,
            commitTokensRef,
            transientPreviewKeysRef,
            mountedRef,
            setDraftState,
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
            <MidiFxRowList
                trackId={track.id}
                midiFx={track.midiFx}
                draftValues={draftValues}
                onToggleBypass={handleToggleBypass}
                onRemove={handleRemove}
                onParamChange={handleParamChange}
                onParamCancel={handleParamCancel}
            />
            <AddMidiFxControls trackId={track.id} showAdd={showAdd} onShowAddChange={setShowAdd} />
        </MixerSection>
    );
};
