import { type ReactElement, useEffect, useState } from 'react';

import { Loader2, Sparkles } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverTrigger } from '#/components/ui/popover';
import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import {
    aiBackendPreferenceStore,
    hostedLlmProviderStatusStore,
    type LlmEngineStatus,
    llmStatusStore,
    machineMemoryStore,
} from '#/modules/AiRuntime/stores';
import {
    chooseLocalModel,
    listOfferedLocalModels,
    readMachineMemory,
    resolveBackend,
    WEBLLM_MODELS,
    getActiveModelId,
} from '#/modules/AiRuntime/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';

import { pickedLocalModelStore } from '../../../stores/pickedLocalModelStore';
import { pickLocalModel } from '../../../useCases/pickLocalModel';

import { describeNoFittingModel, ModelMenu, type ModelMenuSource } from './ModelMenu';

type LlmStatusBadgeProps = {
    status: LlmEngineStatus;
    onLoad: (modelId?: string) => void;
};

const REFUSAL_LABELS = {
    'shader-f16-unavailable': 'Needs shader-f16',
    'insufficient-storage': 'Not enough storage',
    'gpu-memory': 'Not enough GPU memory',
} as const;

type RefusedStatus = Extract<LlmEngineStatus, { state: 'error' }>;

/** A retry cannot supply a GPU feature this machine lacks, so that refusal names no model to retry. */
function getRetryModelId(refusal: NonNullable<RefusedStatus['refusal']>): string | undefined {
    if (refusal.reason === 'shader-f16-unavailable') {
        return undefined;
    }
    return refusal.modelId;
}

function getHostedProviderLabel(provider: 'anthropic' | 'openai' | 'openai-compatible'): string {
    if (provider === 'anthropic') {
        return 'Anthropic';
    }
    if (provider === 'openai') {
        return 'OpenAI';
    }
    return 'OpenAI-compatible';
}

function describeHostedModel(hostedProvider: typeof hostedLlmProviderStatusStore.value): string {
    if (!hostedProvider) {
        return 'Configure a hosted provider in Preferences.';
    }
    return `${getHostedProviderLabel(hostedProvider.provider)} · ${hostedProvider.model}`;
}

/** Names the attempt answering now from the status alone, never from the preference or the resolved route. */
function getAnsweringName(status: Extract<LlmEngineStatus, { state: 'generating' }>): string {
    if (status.backend === 'cloud') {
        return `${getHostedProviderLabel(status.provider)} · ${status.modelId}`;
    }
    const model = WEBLLM_MODELS.find((candidate) => candidate.id === status.modelId);
    return `Browser · ${model?.displayName ?? status.modelId}`;
}

export const LlmStatusBadge = ({ status, onLoad }: LlmStatusBadgeProps): ReactElement | null => {
    const [showPanel, setShowPanel] = useState(false);
    const { modelId: pickedModelId } = useStore(pickedLocalModelStore, { modelId: null });
    // The engine keeps the last model it loaded through an unload, so it is read again on each status change.
    const lastLoadedModelId = useStoreSelector(llmStatusStore, () => getActiveModelId());
    let unpickedModelId = lastLoadedModelId;
    if (status.state === 'ready' && status.backend === 'webllm') {
        unpickedModelId = status.modelId;
    }
    const wantedModelId = pickedModelId ?? unpickedModelId;
    const machineMemory = useStore(machineMemoryStore, { state: 'unread' });
    useEffect(() => {
        void readMachineMemory();
    }, []);
    const offeredModels = listOfferedLocalModels(machineMemory);
    // The picker never offers to download a model this machine cannot run, whatever was selected before.
    const selectedModelId = chooseLocalModel(offeredModels, wantedModelId)?.id ?? wantedModelId;
    const backendPreference = useStore(aiBackendPreferenceStore, 'auto');
    const hostedProviderStatus = useStore(hostedLlmProviderStatusStore, null);
    // Browser-local availability is only known once BrowserAi's adapter/device
    // probe settles, and this badge must re-render when it does.
    const capabilityState = useStore(capabilityStore, { phase: 'idle' });
    const isDetectingBrowserAi = capabilityState?.phase === 'idle' || capabilityState?.phase === 'detecting';
    // `resolveBackend()` reads BrowserAi's capability store, so it is selected
    // from that store rather than called bare in the render body: a bare call
    // exposes no dependency, so it is cached against the props it appears to
    // depend on and keeps answering "none" after detection admits a device.
    // Selecting also re-runs it on every render, which is what keeps the
    // preference and hosted-provider stores honest.
    const resolvedBackend = useStoreSelector(capabilityStore, () => resolveBackend());
    // One resolution decides both whether AI is available and which backend the
    // menu describes. Reading availability through a second predicate lets the
    // two answers disagree — an available badge over a menu that still
    // describes no backend.
    const backend = status.state === 'ready' || status.state === 'generating' ? status.backend : resolvedBackend;

    if (backend === 'none') {
        let unavailableLabel = 'AI unavailable';
        let unavailableTitle = 'No configured AI backend is available';
        if (backendPreference === 'cloud') {
            unavailableLabel = 'Configure hosted AI';
            unavailableTitle = 'Configure a hosted AI provider in Preferences';
        } else if (isDetectingBrowserAi) {
            unavailableLabel = 'Checking AI availability';
            unavailableTitle = 'Detecting this browser’s AI capability';
        } else if (backendPreference === 'webllm') {
            unavailableLabel = MODEL_RELEASE_ADMISSION.webLlm ? 'WebGPU unavailable' : 'Local AI unavailable';
            unavailableTitle = MODEL_RELEASE_ADMISSION.webLlm
                ? 'Browser WebLLM requires WebGPU support'
                : 'No browser language model is admitted in this release';
        }
        return (
            <span className="truncate text-[11px] text-text-tertiary" title={unavailableTitle}>
                {unavailableLabel}
            </span>
        );
    }

    let menuSource: ModelMenuSource;
    if (backend === 'cloud') {
        menuSource = { backend, hostedName: describeHostedModel(hostedProviderStatus) };
    } else {
        menuSource = { backend, offeredModels, machineMemory, selectedModelId, onSelectModel: pickLocalModel };
    }
    const menuProps = {
        source: menuSource,
        onClose: () => setShowPanel(false),
        onLoad: (modelId: string) => {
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
        const answering = `Answering with ${getAnsweringName(status)}`;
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
                <ModelMenu
                    label="AI Model Refused"
                    engine={{
                        state: 'unloaded',
                        failure: { message: status.message, retryModelId: getRetryModelId(status.refusal) },
                    }}
                    {...menuProps}
                />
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
    const needsLicenceNotice =
        backend === 'webllm' &&
        offeredModels.find((model) => model.id === selectedModelId)?.licenceNotice !== undefined;
    // A licensed or a picked model retries through the menu, which offers its download beside what it needs.
    if (needsLicenceNotice || (backend === 'webllm' && pickedModelId !== null)) {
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
                <ModelMenu
                    label="AI Model Retry"
                    engine={{ state: 'unloaded', failure: { message: status.message } }}
                    {...menuProps}
                />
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
