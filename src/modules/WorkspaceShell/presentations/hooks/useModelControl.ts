import { useEffect } from 'react';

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
    getActiveModelId,
    listOfferedLocalModels,
    readMachineMemory,
    resolveBackend,
    retryBrowserAiCapabilityCheck,
    WEBLLM_MODELS,
} from '#/modules/AiRuntime/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { pickedLocalModelStore } from '../../stores/pickedLocalModelStore';
import { pickLocalModel } from '../../useCases/pickLocalModel';

import type { LoadFailure, ModelMenuSource } from '../views/Prompt/ModelMenu';

type MachineMemoryReading = Parameters<typeof listOfferedLocalModels>[0];

type OfferedModels = ReturnType<typeof listOfferedLocalModels>;

type Backend = ReturnType<typeof resolveBackend>;

type AnsweringStatus = Extract<LlmEngineStatus, { state: 'generating' }>;

type LoadedStatus = Extract<LlmEngineStatus, { state: 'ready' | 'generating' }>;

type RefusedStatus = Extract<LlmEngineStatus, { state: 'error' }>;

/** Why no backend can run, in a few words and in a sentence. */
type UnavailableBackend = {
    label: string;
    title: string;
    isChecking: boolean;
    retryCheck?: { disabled: boolean; disabledTitle: string; onRetry: () => void };
};

export type ModelControl = {
    backend: Backend;
    /** Says something only while `backend` is `none`. */
    unavailable: UnavailableBackend;
    menuSource: ModelMenuSource;
    hostedProviderStatus: typeof hostedLlmProviderStatusStore.value;
    offeredModels: OfferedModels;
    machineMemory: MachineMemoryReading;
    selectedModelId: string;
    /** A licensed or a picked local model is loaded again only through the download offer. */
    needsDownloadOffer: boolean;
    failure: LoadFailure | undefined;
};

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

export function getModelName(status: LoadedStatus): string {
    if (status.backend === 'cloud') {
        return status.modelId;
    }
    return WEBLLM_MODELS.find((candidate) => candidate.id === status.modelId)?.displayName ?? status.modelId;
}

/** Names the attempt answering now from the status alone, never from the preference or the resolved route. */
export function describeAnsweringTurn(status: AnsweringStatus): string {
    let origin = 'Browser';
    if (status.backend === 'cloud') {
        origin = getHostedProviderLabel(status.provider);
    }
    return `Answering with ${origin} · ${getModelName(status)}`;
}

type UnavailableBackendQuery = {
    preference: typeof aiBackendPreferenceStore.value;
    isDetectingBrowserAi: boolean;
    isBrowserAiProbeTimedOut: boolean;
    isTransportBusy: boolean;
    /** Whether this release admits a browser language model at all. */
    isBrowserModelAdmitted: boolean;
};

function describeUnavailableBackend({
    preference,
    isDetectingBrowserAi,
    isBrowserAiProbeTimedOut,
    isTransportBusy,
    isBrowserModelAdmitted,
}: UnavailableBackendQuery): UnavailableBackend {
    if (preference === 'cloud') {
        const title = 'Configure a hosted AI provider in Preferences';
        return { label: 'Configure hosted AI', title, isChecking: false };
    }
    if (isDetectingBrowserAi) {
        const title = 'Detecting this browser’s AI capability';
        return { label: 'Checking AI availability', title, isChecking: true };
    }
    if (isBrowserAiProbeTimedOut && isBrowserModelAdmitted) {
        const message = "Couldn't check the graphics card yet.";
        return {
            label: message,
            title: message,
            isChecking: false,
            retryCheck: {
                disabled: isTransportBusy,
                disabledTitle: 'Stop playback or recording before checking the graphics card',
                onRetry: () => {
                    void retryBrowserAiCapabilityCheck();
                },
            },
        };
    }
    if (preference !== 'webllm') {
        return { label: 'AI unavailable', title: 'No configured AI backend is available', isChecking: false };
    }
    if (isBrowserModelAdmitted) {
        return { label: 'WebGPU unavailable', title: 'Browser WebLLM requires WebGPU support', isChecking: false };
    }
    const title = 'No browser language model is admitted in this release';
    return { label: 'Local AI unavailable', title, isChecking: false };
}

/** A retry cannot supply a GPU feature this machine lacks, so that refusal names no model to retry. */
function getRetryModelId(refusal: NonNullable<RefusedStatus['refusal']>): string | undefined {
    if (refusal.reason === 'shader-f16-unavailable') {
        return undefined;
    }
    return refusal.modelId;
}

type LoadFailureQuery = {
    status: LlmEngineStatus;
    backend: Backend;
    /** The model a plain local failure retries; none where the download offer is the way back. */
    plainRetryModelId: string | undefined;
};

function getLoadFailure({ status, backend, plainRetryModelId }: LoadFailureQuery): LoadFailure | undefined {
    if (status.state !== 'error') {
        return undefined;
    }
    if (backend !== 'webllm') {
        return { message: status.message };
    }
    if (status.refusal !== undefined) {
        return { message: status.message, retryModelId: getRetryModelId(status.refusal) };
    }
    return { message: status.message, retryModelId: plainRetryModelId };
}

type LocalModelChoice = {
    pickedModelId: string | null;
    offeredModels: OfferedModels;
    machineMemory: MachineMemoryReading;
    selectedModelId: string;
};

function useLocalModelChoice(status: LlmEngineStatus): LocalModelChoice {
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

    return { pickedModelId, offeredModels, machineMemory, selectedModelId };
}

function useIsTransportBusy(): boolean {
    const transportState = useStore(transportStore, defaultTransportState);
    const isRecordingStarting = useStore(recordingStartStore, false);
    return transportState.isPlaying || transportState.isRecording || isRecordingStarting;
}

/**
 * The one reading of which model the app would run, that every control offering the model menu shows.
 */
export function useModelControl(status: LlmEngineStatus): ModelControl {
    // Compiled, the backend selector below is hoisted and never re-runs when the preference or hosted provider changes.
    'use no memo';

    const { pickedModelId, offeredModels, machineMemory, selectedModelId } = useLocalModelChoice(status);
    const backendPreference = useStore(aiBackendPreferenceStore, 'auto');
    const hostedProviderStatus = useStore(hostedLlmProviderStatusStore, null);
    // Browser-local availability is only known once BrowserAi's adapter/device
    // probe settles, and the control must re-render when it does.
    const capabilityState = useStore(capabilityStore, { phase: 'idle' });
    const isTransportBusy = useIsTransportBusy();
    const isDetectingBrowserAi = capabilityState.phase === 'idle' || capabilityState.phase === 'detecting';
    const isBrowserAiProbeTimedOut = capabilityState.phase === 'timed-out';
    // `resolveBackend()` reads BrowserAi's capability store, so it is selected
    // from that store rather than called bare in the render body: a bare call
    // exposes no dependency, so it is cached against the props it appears to
    // depend on and keeps answering "none" after detection admits a device.
    // Selecting also re-runs it on every render, which is what keeps the
    // preference and hosted-provider stores honest.
    const resolvedBackend = useStoreSelector(capabilityStore, () => resolveBackend());
    // One resolution decides both whether AI is available and which backend the
    // menu describes. Reading availability through a second predicate lets the
    // two answers disagree — an available control over a menu that still
    // describes no backend.
    const backend = status.state === 'ready' || status.state === 'generating' ? status.backend : resolvedBackend;

    const unavailable = describeUnavailableBackend({
        preference: backendPreference,
        isDetectingBrowserAi,
        isBrowserAiProbeTimedOut,
        isTransportBusy,
        isBrowserModelAdmitted: MODEL_RELEASE_ADMISSION.webLlm,
    });
    let menuSource: ModelMenuSource;
    if (backend === 'none') {
        menuSource = {
            backend,
            reason: unavailable.retryCheck ? unavailable.label : unavailable.title,
            retryCheck: unavailable.retryCheck,
        };
    } else if (backend === 'cloud') {
        menuSource = { backend, hostedName: describeHostedModel(hostedProviderStatus) };
    } else {
        menuSource = { backend, offeredModels, machineMemory, selectedModelId, onSelectModel: pickLocalModel };
    }

    const selectedModel = offeredModels.find((model) => model.id === selectedModelId);
    const needsDownloadOffer =
        backend === 'webllm' && (pickedModelId !== null || selectedModel?.licenceNotice !== undefined);
    const plainRetryModelId = needsDownloadOffer ? undefined : selectedModelId;

    return {
        backend,
        unavailable,
        menuSource,
        hostedProviderStatus,
        offeredModels,
        machineMemory,
        selectedModelId,
        needsDownloadOffer,
        failure: getLoadFailure({ status, backend, plainRetryModelId }),
    };
}
