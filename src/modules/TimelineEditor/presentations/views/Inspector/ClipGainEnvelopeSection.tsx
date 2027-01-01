import { type ReactElement, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { Switch } from '#/components/ui/switch';
import { useStore } from '#/infra/store/useStore';
import { defaultGainEnvelopeStoreState, gainEnvelopeStore, type GainEnvelopePoint } from '#/modules/Arrangement/stores';
import { getClipGainEnvelope } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

type ClipGainEnvelopeSectionProps = {
    clipId: string;
    duration: number;
};

// The envelope edits dispatch through the command path (#4617); the guarded
// inverses live beside their siblings in Arrangement's handlers.
function dispatchToggle(clipId: string, expectedEnabled: boolean | undefined): void {
    void executeUserAppAction({
        type: 'toggleClipGainEnvelope',
        payload: expectedEnabled === undefined ? { clipId } : { clipId, expectedEnabled },
    });
}

function dispatchAddPoint(clipId: string, beatOffset: number): Promise<void> {
    return Promise.resolve(
        executeUserAppAction({ type: 'addGainEnvelopePoint', payload: { clipId, beatOffset, gainDb: 0 } })
    );
}

function dispatchRemovePoint(clipId: string, pointId: string): void {
    void executeUserAppAction({ type: 'removeGainEnvelopePoint', payload: { clipId, pointId } });
}

function dispatchReset(clipId: string): void {
    void executeUserAppAction({ type: 'resetClipGainEnvelope', payload: { clipId } });
}

function formatPointGain(gainDb: number): string {
    const fixed = gainDb.toFixed(1);
    if (gainDb > 0) {
        return `+${fixed} dB`;
    }
    return `${fixed} dB`;
}

type AddBreakpointButtonProps = {
    clipId: string;
    midpointBeat: number;
    hasMidpointPoint: boolean;
};

const AddBreakpointButton = ({ clipId, midpointBeat, hasMidpointPoint }: AddBreakpointButtonProps): ReactElement => {
    const [pendingAdd, setPendingAdd] = useState(false);
    const pendingAddRef = useRef(false);
    const isAddDisabled = hasMidpointPoint || pendingAdd;

    return (
        <Button
            variant="default"
            size="xs"
            grow
            lamp={false}
            type="button"
            disabled={isAddDisabled}
            title={hasMidpointPoint ? 'Breakpoint already exists at midpoint' : 'Add breakpoint at midpoint'}
            onClick={() => {
                if (hasMidpointPoint || pendingAddRef.current) {
                    return;
                }
                pendingAddRef.current = true;
                setPendingAdd(true);
                void dispatchAddPoint(clipId, midpointBeat).finally(() => {
                    pendingAddRef.current = false;
                    setPendingAdd(false);
                });
            }}
            aria-label="Add breakpoint"
        >
            Add breakpoint
        </Button>
    );
};

type EnvelopePointsSubPanelProps = {
    clipId: string;
    midpointBeat: number;
    hasMidpointPoint: boolean;
    points: readonly GainEnvelopePoint[];
};

const EnvelopePointsSubPanel = ({
    clipId,
    midpointBeat,
    hasMidpointPoint,
    points,
}: EnvelopePointsSubPanelProps): ReactElement => (
    <div className="mt-1.5 flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
            <AddBreakpointButton clipId={clipId} midpointBeat={midpointBeat} hasMidpointPoint={hasMidpointPoint} />
            <Button
                variant="default"
                size="xs"
                lamp={false}
                type="button"
                onClick={() => dispatchReset(clipId)}
                aria-label="Reset gain envelope"
            >
                Reset
            </Button>
        </div>
        {points.length > 0 ? (
            <div className="flex flex-col gap-1">
                {points.map((pt) => (
                    <div className="flex items-center gap-2 text-[11px] leading-4 tabular-nums" key={pt.id}>
                        <span className="text-text-tertiary">@{pt.beatOffset.toFixed(1)}</span>
                        <span className="flex-1 text-right text-text-secondary">{formatPointGain(pt.gainDb)}</span>
                        <Button
                            variant="bare"
                            size="icon-xs"
                            type="button"
                            className="text-text-tertiary hover:text-text-primary"
                            onClick={() => dispatchRemovePoint(clipId, pt.id)}
                            aria-label={`Remove breakpoint at beat ${pt.beatOffset}`}
                        >
                            ×
                        </Button>
                    </div>
                ))}
            </div>
        ) : null}
    </div>
);

export const ClipGainEnvelopeSection = ({ clipId, duration }: ClipGainEnvelopeSectionProps): ReactElement => {
    const { envelopes } = useStore(gainEnvelopeStore, defaultGainEnvelopeStoreState);
    const [showPoints, setShowPoints] = useState(false);

    const storedEnvelope = envelopes[clipId];
    const envelope = getClipGainEnvelope(clipId, envelopes);
    const pointCount = envelope.points.length;
    const midpointBeat = Math.max(0, duration / 2);
    const hasMidpointPoint = envelope.points.some(
        (point) => Math.abs(point.beatOffset - midpointBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE
    );

    return (
        <div>
            <div className="flex min-h-[26px] items-center gap-2">
                <span className="flex-1 text-xs leading-4 text-text-secondary">Gain envelope</span>
                <button
                    type="button"
                    aria-expanded={showPoints}
                    onClick={() => setShowPoints((open) => !open)}
                    className="cursor-pointer text-[11px] leading-[14px] tabular-nums text-text-tertiary hover:text-text-primary"
                >
                    {pointCount} {pointCount === 1 ? 'point' : 'points'}
                </button>
                <Switch
                    checked={envelope.enabled}
                    onCheckedChange={() => dispatchToggle(clipId, storedEnvelope?.enabled)}
                    aria-label={envelope.enabled ? 'Disable gain envelope' : 'Enable gain envelope'}
                />
            </div>
            {showPoints ? (
                <EnvelopePointsSubPanel
                    clipId={clipId}
                    midpointBeat={midpointBeat}
                    hasMidpointPoint={hasMidpointPoint}
                    points={envelope.points}
                />
            ) : null}
        </div>
    );
};
