import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { Power, Trash2, Settings2 } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { previewMidiFxParam } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { cn } from '#/utils/Styles/cn';
import {
    readMidiFxDisplayValue,
    readTrackMidiFxCommittedValue,
    TRACK_MIDI_FX_PARAMETERS,
} from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type MidiFx, type Track } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackMidiFxSectionProps = {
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

type ParamSettlementInput = {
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

type ParamCancelInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    commitTokensRef: { current: Record<string, number> };
    transientPreviewKeysRef: { current: Record<string, TransientPreviewTarget> };
    mountedRef: { current: boolean };
    setDraftState: (updater: (prev: DraftState) => DraftState) => void;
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
}: ParamSettlementInput): Promise<void> {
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

function cancelMidiFxParamGesture({
    trackId,
    fxId,
    paramId,
    commitTokensRef,
    transientPreviewKeysRef,
    mountedRef,
    setDraftState,
}: ParamCancelInput): void {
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

export const TrackMidiFxSection = ({ track }: TrackMidiFxSectionProps): ReactElement | null => {
    const sectionId = useId();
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

    const midiFx = track.midiFx || [];
    const draftValues = draftState.trackId === track.id ? draftState.values : EMPTY_DRAFTS;

    const handleAddArp = (): void => {
        void dispatchUserMidiFxAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'arp', name: 'Arpeggiator' },
        });
    };
    const handleAddVelocity = (): void => {
        void dispatchUserMidiFxAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'velocity', name: 'Velocity' },
        });
    };
    const handleAddProbability = (): void => {
        void dispatchUserMidiFxAction({
            type: 'addMidiFx',
            payload: { trackId: track.id, fxType: 'probability', name: 'Probability' },
        });
    };

    const handleRemove = (fxId: string): void => {
        void dispatchUserMidiFxAction({
            type: 'removeMidiFx',
            payload: { trackId: track.id, fxId },
        });
    };

    const handleToggleBypass = (fxId: string, current: boolean): void => {
        void dispatchUserMidiFxAction({
            type: 'bypassMidiFx',
            payload: { trackId: track.id, fxId, bypassed: !current },
        });
    };

    const handleParamChange = (fxId: string, paramId: string, value: number, isTransient = false): void => {
        if (!mountedRef.current) {
            return;
        }
        const draftKey = `${fxId}:${paramId}`;
        const tokenKey = `${track.id}:${fxId}:${paramId}`;
        const token = (commitTokensRef.current[tokenKey] ?? 0) + 1;
        commitTokensRef.current[tokenKey] = token;
        setDraftState((prev) => {
            const baseValues = prev.trackId === track.id ? prev.values : EMPTY_DRAFTS;
            return { trackId: track.id, values: { ...baseValues, [draftKey]: value } };
        });
        if (isTransient) {
            const fallbackFx = midiFx.find((candidate) => candidate.id === fxId);
            transientPreviewKeysRef.current[tokenKey] = { trackId: track.id, fxId, paramId, fallbackFx };
            previewMidiFxParam({ trackId: track.id, fxId, paramId, value });
            return;
        }
        void commitMidiFxParamChange({
            trackId: track.id,
            fxId,
            paramId,
            value,
            draftKey,
            tokenKey,
            token,
            fallbackMidiFx: midiFx,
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

    return (
        <InspectorFoldRow name="MIDI Effects" value={String(midiFx.length)}>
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
                                <Row gap={0.5} className="-mr-1.5">
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="h-6 w-6"
                                                aria-label={
                                                    fx.bypassed ? `Enable ${labelPrefix}` : `Bypass ${labelPrefix}`
                                                }
                                                aria-pressed={fx.bypassed}
                                                onClick={() => handleToggleBypass(fx.id, fx.bypassed)}
                                            >
                                                <Power
                                                    className={cn(
                                                        'size-3',
                                                        !fx.bypassed ? 'text-state-success' : undefined
                                                    )}
                                                />
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                            {fx.bypassed ? 'Enable' : 'Bypass'} {labelPrefix}
                                        </TooltipContent>
                                    </Tooltip>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="h-6 w-6"
                                                aria-label={`Remove ${labelPrefix}`}
                                                onClick={() => handleRemove(fx.id)}
                                            >
                                                <Trash2 className="size-3 text-muted-foreground" />
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">Remove {labelPrefix}</TooltipContent>
                                    </Tooltip>
                                </Row>
                            </Row>

                            {/* Parameter Controls */}
                            <Row align="stretch" wrap gap={4} className="py-1">
                                {fx.type === 'arp' ? (
                                    <>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} rate`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.arp.rate.fallback}
                                                value={readMidiFxDisplayValue(
                                                    fx,
                                                    'rate',
                                                    TRACK_MIDI_FX_PARAMETERS.arp.rate,
                                                    draftValues
                                                )}
                                                min={0.125}
                                                max={1}
                                                step={0.125}
                                                fineStep={0.025}
                                                gestureOwner={`${track.id}:${fx.id}:rate`}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'rate', value, isTransient)
                                                }
                                                onGestureCancel={() => handleParamCancel(fx.id, 'rate')}
                                            />
                                            <MixerStripValue size="sm">Rate</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <DawCompactSelect
                                                id={`${sectionId}-${index}-mode`}
                                                aria-label={`${fx.name} ${index + 1} mode`}
                                                className="text-[10px] outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                                                value={readMidiFxDisplayValue(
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
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.velocity.scale.fallback}
                                                value={readMidiFxDisplayValue(
                                                    fx,
                                                    'scale',
                                                    TRACK_MIDI_FX_PARAMETERS.velocity.scale,
                                                    draftValues
                                                )}
                                                min={0.1}
                                                max={2}
                                                step={0.05}
                                                fineStep={0.01}
                                                gestureOwner={`${track.id}:${fx.id}:scale`}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'scale', value, isTransient)
                                                }
                                                onGestureCancel={() => handleParamCancel(fx.id, 'scale')}
                                            />
                                            <MixerStripValue size="sm">Scale</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} offset`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.velocity.offset.fallback}
                                                value={readMidiFxDisplayValue(
                                                    fx,
                                                    'offset',
                                                    TRACK_MIDI_FX_PARAMETERS.velocity.offset,
                                                    draftValues
                                                )}
                                                min={-64}
                                                max={64}
                                                step={1}
                                                fineStep={1}
                                                bipolar
                                                gestureOwner={`${track.id}:${fx.id}:offset`}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'offset', value, isTransient)
                                                }
                                                onGestureCancel={() => handleParamCancel(fx.id, 'offset')}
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
                                                value={readMidiFxDisplayValue(
                                                    fx,
                                                    'chance',
                                                    TRACK_MIDI_FX_PARAMETERS.probability.chance,
                                                    draftValues
                                                )}
                                                min={0}
                                                max={100}
                                                step={1}
                                                fineStep={1}
                                                gestureOwner={`${track.id}:${fx.id}:chance`}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'chance', value, isTransient)
                                                }
                                                onGestureCancel={() => handleParamCancel(fx.id, 'chance')}
                                            />
                                            <MixerStripValue size="sm">Chance</MixerStripValue>
                                        </Stack>
                                        <Stack align="center" gap={1}>
                                            <RotaryKnob
                                                aria-label={`${fx.name} ${index + 1} seed`}
                                                size="sm"
                                                defaultValue={TRACK_MIDI_FX_PARAMETERS.probability.seed.fallback}
                                                value={readMidiFxDisplayValue(
                                                    fx,
                                                    'seed',
                                                    TRACK_MIDI_FX_PARAMETERS.probability.seed,
                                                    draftValues
                                                )}
                                                min={1}
                                                max={65535}
                                                step={1}
                                                fineStep={1}
                                                gestureOwner={`${track.id}:${fx.id}:seed`}
                                                onChange={(value, isTransient) =>
                                                    handleParamChange(fx.id, 'seed', value, isTransient)
                                                }
                                                onGestureCancel={() => handleParamCancel(fx.id, 'seed')}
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
        </InspectorFoldRow>
    );
};
