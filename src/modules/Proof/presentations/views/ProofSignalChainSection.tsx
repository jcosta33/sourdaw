import { type ReactElement } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { type ProofPatch } from '../../models/ProofPatch';
import { useProofMeter } from '../hooks/useProofMeter';

import { MODULE_COLORS, MODULE_LABELS, type ProofPatchChange } from './proofPanelModel';

// ── Signal chain ───────────────────────────────────────────────────────────

const ProofChainStage = ({
    moduleIdx,
    slot,
    onMove,
}: {
    moduleIdx: number;
    slot: number;
    onMove: (fromIdx: number, direction: -1 | 1) => void;
}): ReactElement => {
    const moduleLabel = MODULE_LABELS[moduleIdx] ?? 'module';

    return (
        <Row gap={1}>
            <Stack
                align="center"
                gap={0.5}
                className="px-2 py-1.5 rounded bg-surface-base/80 border border-border/30"
            >
                <span className="text-[9px] font-bold" style={{ color: MODULE_COLORS[moduleIdx] }}>
                    {moduleLabel}
                </span>
                <Row align="stretch" gap={0.5}>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="text-[8px] text-muted-foreground hover:text-foreground cursor-pointer px-1"
                        onClick={() => onMove(slot, -1)}
                        disabled={slot === 0}
                        aria-label={`Move ${moduleLabel} earlier in the chain`}
                    >
                        ←
                    </Button>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="text-[8px] text-muted-foreground hover:text-foreground cursor-pointer px-1"
                        onClick={() => onMove(slot, 1)}
                        disabled={slot === 4}
                        aria-label={`Move ${moduleLabel} later in the chain`}
                    >
                        →
                    </Button>
                </Row>
            </Stack>
            {slot < 4 ? <div className="w-4 h-px bg-border/30" /> : null}
        </Row>
    );
};

const ProofChainOrderEditor = ({
    patch,
    deviceId,
    onChainReorder,
}: {
    patch: ProofPatch;
    deviceId: string;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
}): ReactElement => {
    const moveModule = (fromIdx: number, direction: -1 | 1) => {
        const toIdx = fromIdx + direction;
        if (toIdx < 0 || toIdx >= 5) {
            return;
        }
        const newOrder: [number, number, number, number, number] = [...patch.chainOrder];
        const moved = newOrder[fromIdx];
        const displaced = newOrder[toIdx];
        if (moved === undefined || displaced === undefined) {
            return;
        }
        newOrder[fromIdx] = displaced;
        newOrder[toIdx] = moved;
        onChainReorder(newOrder);
    };

    return (
        <div className="relative">
            <span
                id={`${deviceId}-chain-order-label`}
                className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-2 block"
            >
                Signal Chain Order
            </span>
            <Row wrap gap={1} role="group" aria-labelledby={`${deviceId}-chain-order-label`}>
                <span className="text-[7px] text-muted-foreground">IN</span>
                <div className="w-4 h-px bg-border/30" />
                {patch.chainOrder.map((moduleIdx, slot) => (
                    <ProofChainStage key={moduleIdx} moduleIdx={moduleIdx} slot={slot} onMove={moveModule} />
                ))}
                <div className="w-4 h-px bg-border/30" />
                <span className="text-[7px] text-muted-foreground">OUT</span>
            </Row>
            <span className="sr-only" role="status" aria-live="polite">
                {`Signal chain order: ${patch.chainOrder
                    .map((moduleIdx) => MODULE_LABELS[moduleIdx] ?? 'module')
                    .join(', ')}`}
            </span>
        </div>
    );
};

const ProofGainControls = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
}): ReactElement => (
    <Row align="stretch" gap={8}>
        <Stack align="center" gap={1}>
            <span className="text-[8px] text-muted-foreground">Input Gain</span>
            <RotaryKnob
                value={patch.inputGain}
                aria-label="Input gain"
                onChange={(value, isTransient) => onPatchChange({ key: 'inputGain', value, isTransient })}
                gestureOwner={gestureOwner}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={0}
                size="md"
                tone="cyan"
                gestureAuthority={gestureAuthority}
            />
            <span className="text-[7px] text-muted-foreground font-mono">
                {patch.inputGain > 0 ? '+' : ''}
                {patch.inputGain.toFixed(1)} dB
            </span>
        </Stack>
        <Stack align="center" gap={1}>
            <span className="text-[8px] text-muted-foreground">Output Gain</span>
            <RotaryKnob
                value={patch.outputGain}
                aria-label="Output gain"
                onChange={(value, isTransient) => onPatchChange({ key: 'outputGain', value, isTransient })}
                gestureOwner={gestureOwner}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={0}
                size="md"
                tone="cyan"
                gestureAuthority={gestureAuthority}
            />
            <span className="text-[7px] text-muted-foreground font-mono">
                {patch.outputGain > 0 ? '+' : ''}
                {patch.outputGain.toFixed(1)} dB
            </span>
        </Stack>
    </Row>
);

export const ProofSignalChain = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onChainReorder,
}: {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
}): ReactElement => (
    <Stack grow gap={4} className="px-4 py-3">
        {/* Chain reorder */}
        <ProofChainOrderEditor patch={patch} deviceId={deviceId} onChainReorder={onChainReorder} />

        {/* Latency info */}
        <ProofLatencyReadout deviceId={deviceId} />

        {/* Input/Output gain */}
        <ProofGainControls
            patch={patch}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    </Stack>
);

const ProofLatencyReadout = ({ deviceId }: { deviceId: string }): ReactElement => {
    const latency = useProofMeter(deviceId, (state) => state.latency);

    return (
        <Row gap={4} className="text-[8px] text-muted-foreground">
            <span>
                Reported latency: <span className="text-foreground font-mono">{latency} samples</span>
                {latency > 0 ? ` (${((latency / getAudioSampleRate()) * 1000).toFixed(1)}ms)` : ''}
            </span>
        </Row>
    );
};
