import { type ReactElement, useState } from 'react';

import { Loader2, Sparkles } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverTrigger } from '#/components/ui/popover';
import { type LlmEngineStatus } from '#/modules/AiRuntime/stores';

import { describeAnsweringTurn, useModelControl } from '../../hooks/useModelControl';

import { describeNoFittingModel, ModelMenu } from './ModelMenu';

type LlmStatusBadgeProps = {
    status: LlmEngineStatus;
    onLoad: (modelId?: string) => void;
};

const REFUSAL_LABELS = {
    'shader-f16-unavailable': 'Needs shader-f16',
    'insufficient-storage': 'Not enough storage',
    'gpu-memory': 'Not enough GPU memory',
} as const;

export const LlmStatusBadge = ({ status, onLoad }: LlmStatusBadgeProps): ReactElement | null => {
    const [showPanel, setShowPanel] = useState(false);
    const control = useModelControl(status);
    const { backend, offeredModels, machineMemory, selectedModelId, failure } = control;

    if (backend === 'none') {
        if (control.unavailable.retryCheck !== undefined) {
            const { retryCheck } = control.unavailable;
            return (
                <Row gap={1.5} shrink={false}>
                    <span className="truncate text-[11px] text-text-tertiary" title={control.unavailable.title}>
                        {control.unavailable.label}
                    </span>
                    <Button
                        variant="ghost"
                        size="xs"
                        type="button"
                        disabled={retryCheck.disabled}
                        title={
                            retryCheck.disabled
                                ? retryCheck.disabledTitle
                                : 'Check graphics card availability again'
                        }
                        onClick={retryCheck.onRetry}
                        className="h-6 px-2 font-medium text-text-secondary hover:text-text-primary hover:bg-accent transition-all"
                    >
                        Check again
                    </Button>
                </Row>
            );
        }
        return (
            <span className="truncate text-[11px] text-text-tertiary" title={control.unavailable.title}>
                {control.unavailable.label}
            </span>
        );
    }

    const menuProps = {
        source: control.menuSource,
        onClose: () => setShowPanel(false),
        onLoad: (modelId?: string) => {
            setShowPanel(false);
            onLoad(modelId);
        },
    };

    // ── Idle: model menu ────────────────────────────────────────────────────
    if (status.state === 'idle') {
        return (
            <Popover open={showPanel} onOpenChange={setShowPanel}>
                <PopoverTrigger asChild>
                    <Button
                        variant="ghost"
                        size="xs"
                        type="button"
                        className="h-6 gap-1 px-2 font-medium text-text-secondary hover:text-text-primary hover:bg-accent transition-all"
                        title="Load AI model"
                    >
                        <Sparkles className="size-2.5" aria-hidden="true" />
                        <span className="truncate">{backend === 'cloud' ? 'Hosted AI' : 'Load AI'}</span>
                    </Button>
                </PopoverTrigger>
                <ModelMenu label="AI Model Setup" engine={{ state: 'unloaded' }} {...menuProps} />
            </Popover>
        );
    }

    // ── Loading: progress indicator ─────────────────────────────────────────
    if (status.state === 'loading') {
        return (
            <Row gap={1.5} shrink={false} title={status.text}>
                <Loader2 className="size-3 shrink-0 animate-spin text-lit" aria-hidden="true" />
                <span className="truncate text-[11px] text-lit tabular-nums">{Math.round(status.progress * 100)}%</span>
            </Row>
        );
    }

    // ── Ready: compact pill + model menu ────────────────────────────────────
    if (status.state === 'ready') {
        return (
            <Popover open={showPanel} onOpenChange={setShowPanel}>
                <PopoverTrigger asChild>
                    <Button
                        variant="default"
                        size="xs"
                        type="button"
                        className="h-6 gap-1 px-2 font-medium text-lit transition-all"
                        title="AI model loaded — click to manage"
                    >
                        <Sparkles className="size-2.5" aria-hidden="true" />
                        <span className="truncate">AI Ready</span>
                    </Button>
                </PopoverTrigger>
                <ModelMenu
                    label="AI Model Status"
                    engine={{ state: 'loaded', modelId: status.modelId }}
                    {...menuProps}
                />
            </Popover>
        );
    }

    // ── Generating ──────────────────────────────────────────────────────────
    if (status.state === 'generating') {
        const answering = describeAnsweringTurn(status);
        return (
            <Row gap={1.5} role="status" title={answering}>
                <Loader2 className="size-3 shrink-0 animate-spin text-lit" aria-hidden="true" />
                <span className="max-w-[220px] truncate text-[11px] text-lit">{answering}</span>
            </Row>
        );
    }

    // ── Refused: this machine cannot run the model ─────────────────────────
    if (status.refusal !== undefined && backend === 'webllm') {
        return (
            <Popover open={showPanel} onOpenChange={setShowPanel}>
                <PopoverTrigger asChild>
                    <Button
                        variant="default"
                        size="xs"
                        type="button"
                        className="h-6 gap-1 px-2 font-medium text-destructive hover:bg-destructive/10"
                        title={status.message}
                    >
                        <span className="truncate">{REFUSAL_LABELS[status.refusal.reason]}</span>
                    </Button>
                </PopoverTrigger>
                <ModelMenu label="AI Model Refused" engine={{ state: 'unloaded', failure }} {...menuProps} />
            </Popover>
        );
    }

    // ── Error ───────────────────────────────────────────────────────────────
    if (backend === 'webllm' && offeredModels.length === 0) {
        return (
            <span className="truncate text-[11px] text-text-tertiary" title={describeNoFittingModel(machineMemory)}>
                No local model fits
            </span>
        );
    }
    // A licensed or a picked model retries through the menu, which offers its download beside what it needs.
    if (control.needsDownloadOffer) {
        return (
            <Popover open={showPanel} onOpenChange={setShowPanel}>
                <PopoverTrigger asChild>
                    <Button
                        variant="default"
                        size="xs"
                        type="button"
                        className="h-6 gap-1 px-2 font-medium text-destructive hover:bg-destructive/10"
                        title={status.message}
                    >
                        <span className="truncate">Retry Model Download</span>
                    </Button>
                </PopoverTrigger>
                <ModelMenu label="AI Model Retry" engine={{ state: 'unloaded', failure }} {...menuProps} />
            </Popover>
        );
    }
    return (
        <Button
            variant="default"
            size="xs"
            type="button"
            onClick={() => {
                if (backend === 'webllm') {
                    onLoad(selectedModelId);
                } else {
                    onLoad();
                }
            }}
            className="h-6 gap-1 px-2 font-medium text-destructive hover:bg-destructive/10"
            title={status.message}
        >
            <span className="truncate">{backend === 'webllm' ? 'Retry Model Download' : 'AI Error — retry'}</span>
        </Button>
    );
};
