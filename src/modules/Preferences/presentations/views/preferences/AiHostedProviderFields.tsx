import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawStatusSelect } from '#/components/daw/DawStatusSelect';
import { Button } from '#/components/ui/button';
import { type hostedLlmProviderStatusStore } from '#/modules/AiRuntime/stores';
import {
    getDefaultHostedAnthropicModel,
    HOSTED_ANTHROPIC_THINKING_MIN_BUDGET_TOKENS,
    HOSTED_REASONING_EFFORTS,
    listHostedAnthropicModels,
} from '#/modules/AiRuntime/useCases';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { SettingGroup, SettingRow } from '../preferencesShared';

import { type HostedBackendQuestion, HostedBackendQuestionPrompt } from './HostedBackendQuestionPrompt';

export type HostedProviderSelection = 'anthropic' | 'openai' | 'openai-compatible';
export type HostedProviderAuthentication = 'api-key' | 'none';
export type BackendSelection = 'auto' | 'webllm' | 'cloud';
export type HostedReasoningEffortSelection = (typeof HOSTED_REASONING_EFFORTS)[number];
export type HostedThinkingSelection = '' | 'adaptive' | 'enabled';
export type HostedProviderStatus = typeof hostedLlmProviderStatusStore.value;

export type HostedProviderDraft = {
    provider: HostedProviderSelection;
    model: string;
    baseUrl: string;
    authentication: HostedProviderAuthentication;
    apiKey: string;
    reasoningEffort: HostedReasoningEffortSelection | '';
    thinking: HostedThinkingSelection;
    thinkingBudget: string;
};

type HostedModelOption = {
    label: string;
    value: string;
};

const DEFAULT_OPENAI_MODEL: HostedModelOption = { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra — Recommended' };

const HOSTED_MODEL_OPTIONS: Record<Exclude<HostedProviderSelection, 'openai-compatible'>, HostedModelOption[]> = {
    anthropic: listHostedAnthropicModels(),
    openai: [
        DEFAULT_OPENAI_MODEL,
        { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol — Highest quality' },
        { value: 'gpt-5.6-luna', label: 'GPT-5.6 Luna — Faster, lower cost' },
    ],
};

const CUSTOM_MODEL_VALUE = 'custom';
const MAX_API_KEY_BYTES = 16 * 1024;
/** What the budget field offers first once a fixed thinking budget is chosen. */
const DEFAULT_THINKING_BUDGET_TOKENS = 4096;

const DEFAULT_MODELS: Record<HostedProviderSelection, string> = {
    anthropic: getDefaultHostedAnthropicModel(),
    openai: DEFAULT_OPENAI_MODEL.value,
    'openai-compatible': '',
};

const CONFIGURED_STATUS = { text: 'Configured', tone: 'success' } as const;
const NOT_CONFIGURED_STATUS = { text: 'Not configured', tone: 'warning' } as const;

function isHostedProviderSelection(value: string): value is HostedProviderSelection {
    return value === 'anthropic' || value === 'openai' || value === 'openai-compatible';
}

function isHostedThinkingSelection(value: string): value is HostedThinkingSelection {
    return value === '' || value === 'adaptive' || value === 'enabled';
}

function isHostedReasoningEffortSelection(value: string): value is HostedReasoningEffortSelection {
    return (HOSTED_REASONING_EFFORTS as readonly string[]).includes(value);
}

export function getProviderLabel(provider: HostedProviderSelection): string {
    if (provider === 'anthropic') {
        return 'Anthropic';
    }
    if (provider === 'openai') {
        return 'OpenAI';
    }
    return 'OpenAI-compatible';
}

function formatConfiguredCaption(configured: NonNullable<HostedProviderStatus>): string {
    const authText = configured.authentication === 'api-key' ? 'API-key authentication' : 'no authentication';
    return `Configured: ${getProviderLabel(configured.provider)} / ${configured.model} (${authText})`;
}

export function createProviderSwitchDraft(provider: HostedProviderSelection): HostedProviderDraft {
    return {
        provider,
        model: DEFAULT_MODELS[provider],
        baseUrl: '',
        authentication: 'api-key',
        apiKey: '',
        reasoningEffort: '',
        thinking: '',
        thinkingBudget: String(DEFAULT_THINKING_BUDGET_TOKENS),
    };
}

export function createInitialDraft(configured: HostedProviderStatus): HostedProviderDraft {
    if (configured === null) {
        return createProviderSwitchDraft('anthropic');
    }
    const thinkingType = configured.thinking ? configured.thinking.type : '';
    let budget = String(DEFAULT_THINKING_BUDGET_TOKENS);
    if (configured.thinking?.type === 'enabled') {
        budget = String(configured.thinking.budgetTokens);
    }
    return {
        provider: configured.provider,
        model: configured.model,
        baseUrl: configured.baseUrl ?? '',
        authentication: configured.authentication,
        apiKey: '',
        reasoningEffort: configured.reasoningEffort ?? '',
        thinking: thinkingType,
        thinkingBudget: budget,
    };
}

export function buildDraftThinking(
    draft: HostedProviderDraft
): { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | undefined {
    if (draft.provider !== 'anthropic' || draft.thinking === '') {
        return undefined;
    }
    if (draft.thinking === 'adaptive') {
        return { type: 'adaptive' };
    }
    return { type: 'enabled', budgetTokens: Number(draft.thinkingBudget) };
}

function isConnectDisabled(draft: HostedProviderDraft, configurationPending: boolean): boolean {
    if (configurationPending || !draft.model.trim()) {
        return true;
    }
    if (draft.provider === 'openai-compatible' && !draft.baseUrl.trim()) {
        return true;
    }
    return draft.authentication === 'api-key' && !draft.apiKey.trim();
}

const AnthropicConfigRows = ({
    draft,
    onDraftChange,
}: {
    draft: HostedProviderDraft;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
}): ReactElement => (
    <>
        <SettingRow label="Extended Thinking">
            <DawCompactSelect
                id="hosted-ai-thinking"
                value={draft.thinking}
                onChange={(event) => {
                    const nextThinking = event.target.value;
                    if (isHostedThinkingSelection(nextThinking)) {
                        onDraftChange({ thinking: nextThinking });
                    }
                }}
                size="slot"
                tone="inset"
                className="min-w-0 flex-1"
                aria-label="Extended thinking"
            >
                <option value="">Provider default</option>
                <option value="adaptive">Adaptive</option>
                <option value="enabled">Enabled (fixed budget)</option>
            </DawCompactSelect>
        </SettingRow>
        {draft.thinking === 'enabled' ? (
            <SettingRow label="Thinking Budget">
                <DawCompactInput
                    id="hosted-ai-thinking-budget"
                    size="sidebar"
                    type="number"
                    min={HOSTED_ANTHROPIC_THINKING_MIN_BUDGET_TOKENS}
                    value={draft.thinkingBudget}
                    onChange={(event) => onDraftChange({ thinkingBudget: event.target.value })}
                    monospace
                    className="min-w-0 flex-1"
                    aria-label="Thinking budget tokens"
                />
            </SettingRow>
        ) : null}
    </>
);

const OpenAiCompatibleConfigRows = ({
    draft,
    onDraftChange,
}: {
    draft: HostedProviderDraft;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
}): ReactElement => (
    <>
        <SettingRow label="Base URL">
            <DawCompactInput
                size="sidebar"
                value={draft.baseUrl}
                onChange={(event) => onDraftChange({ baseUrl: event.target.value })}
                placeholder="https://provider.example/v1"
                className="min-w-0 flex-1 font-code"
                aria-label="OpenAI-compatible base URL"
            />
        </SettingRow>
        <SettingRow label="Authentication">
            <DawCompactSelect
                value={draft.authentication}
                onChange={(event) => {
                    const nextAuth = event.target.value;
                    if (nextAuth === 'api-key' || nextAuth === 'none') {
                        onDraftChange({ authentication: nextAuth, apiKey: '' });
                    }
                }}
                size="slot"
                tone="inset"
                className="min-w-0 flex-1"
                aria-label="OpenAI-compatible authentication"
            >
                <option value="api-key">API key</option>
                <option value="none">No authentication</option>
            </DawCompactSelect>
        </SettingRow>
    </>
);

const ProviderSpecificRows = ({
    draft,
    onDraftChange,
}: {
    draft: HostedProviderDraft;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
}): ReactElement => {
    if (draft.provider === 'anthropic') {
        return <AnthropicConfigRows draft={draft} onDraftChange={onDraftChange} />;
    }

    if (draft.provider === 'openai') {
        return (
            <SettingRow label="Reasoning Effort">
                <DawCompactSelect
                    id="hosted-ai-reasoning-effort"
                    value={draft.reasoningEffort}
                    onChange={(event) => {
                        const nextEffort = event.target.value;
                        if (nextEffort === '' || isHostedReasoningEffortSelection(nextEffort)) {
                            onDraftChange({ reasoningEffort: nextEffort });
                        }
                    }}
                    size="slot"
                    tone="inset"
                    className="min-w-0 flex-1"
                    aria-label="Reasoning effort"
                >
                    <option value="">Provider default</option>
                    {HOSTED_REASONING_EFFORTS.map((effort) => (
                        <option key={effort} value={effort}>
                            {effort}
                        </option>
                    ))}
                </DawCompactSelect>
            </SettingRow>
        );
    }

    return <OpenAiCompatibleConfigRows draft={draft} onDraftChange={onDraftChange} />;
};

const ModelConfigRows = ({
    draft,
    onDraftChange,
}: {
    draft: HostedProviderDraft;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
}): ReactElement => {
    const isCompatible = draft.provider === 'openai-compatible';
    const modelOptions = isCompatible ? [] : HOSTED_MODEL_OPTIONS[draft.provider];
    const customFirstPartyModel = !isCompatible && !modelOptions.some((option) => option.value === draft.model);
    const providerLabel = getProviderLabel(draft.provider);

    return (
        <>
            <SettingRow
                label="Model"
                caption={isCompatible ? 'Custom endpoints define their own model IDs.' : undefined}
            >
                {isCompatible ? (
                    <DawCompactInput
                        size="sidebar"
                        value={draft.model}
                        onChange={(event) => onDraftChange({ model: event.target.value })}
                        placeholder="Model identifier from your provider"
                        className="min-w-0 flex-1 font-code"
                        aria-label="Hosted AI model"
                    />
                ) : (
                    <DawCompactSelect
                        value={customFirstPartyModel ? CUSTOM_MODEL_VALUE : draft.model}
                        onChange={(event) => {
                            const nextModel = event.target.value === CUSTOM_MODEL_VALUE ? '' : event.target.value;
                            onDraftChange({ model: nextModel });
                        }}
                        size="slot"
                        tone="inset"
                        className="min-w-0 flex-1"
                        aria-label="Hosted AI model"
                    >
                        {modelOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                        <option value={CUSTOM_MODEL_VALUE}>Custom model ID…</option>
                    </DawCompactSelect>
                )}
            </SettingRow>
            {customFirstPartyModel ? (
                <SettingRow label="Custom Model ID">
                    <DawCompactInput
                        size="sidebar"
                        value={draft.model}
                        onChange={(event) => onDraftChange({ model: event.target.value })}
                        placeholder="Model ID from your provider account"
                        className="min-w-0 flex-1 font-code"
                        aria-label={`Custom ${providerLabel} model ID`}
                    />
                </SettingRow>
            ) : null}
            <ProviderSpecificRows draft={draft} onDraftChange={onDraftChange} />
        </>
    );
};

type ApiKeyRowProps = {
    draft: HostedProviderDraft;
    backendPreference: BackendSelection;
    configurationPending: boolean;
    configurationError: string | null;
    backendQuestion: HostedBackendQuestion | null;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
    onSave: () => void;
    onKeepQuestion: () => void;
    onAcceptQuestion: (question: HostedBackendQuestion) => void;
};

const ApiKeyRow = ({
    draft,
    backendPreference,
    configurationPending,
    configurationError,
    backendQuestion,
    onDraftChange,
    onSave,
    onKeepQuestion,
    onAcceptQuestion,
}: ApiKeyRowProps): ReactElement => {
    const providerLabel = getProviderLabel(draft.provider);
    let apiKeyPlaceholder = `Paste your ${providerLabel} API key`;
    if (draft.authentication === 'none') {
        apiKeyPlaceholder = 'No API key is used for this endpoint';
    }
    const connectDisabled = isConnectDisabled(draft, configurationPending);

    return (
        <SettingRow
            label="API Key"
            caption={
                <>
                    <p>
                        Sent once to create an in-memory native session. Never saved: enter it again after restarting
                        Sourdaw.
                    </p>
                    {configurationError ? (
                        <p className="mt-1.5 text-state-danger" role="alert">
                            {configurationError}
                        </p>
                    ) : null}
                    {backendQuestion !== null && backendPreference === 'auto' ? (
                        <HostedBackendQuestionPrompt
                            providerLabel={backendQuestion.providerLabel}
                            onKeep={onKeepQuestion}
                            onUse={() => onAcceptQuestion(backendQuestion)}
                        />
                    ) : null}
                </>
            }
        >
            <DawCompactInput
                id="hosted-ai-api-key"
                size="sidebar"
                type="password"
                value={draft.apiKey}
                onChange={(event) => {
                    if (new TextEncoder().encode(event.target.value).byteLength <= MAX_API_KEY_BYTES) {
                        onDraftChange({ apiKey: event.target.value });
                    }
                }}
                placeholder={apiKeyPlaceholder}
                autoComplete="new-password"
                disabled={draft.authentication === 'none'}
                maxLength={MAX_API_KEY_BYTES}
                className="min-w-0 flex-1"
                aria-label="Hosted AI API key"
            />
            <Button
                type="button"
                variant="default"
                size="sm"
                lamp={false}
                disabled={connectDisabled}
                onClick={onSave}
            >
                {configurationPending ? (
                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Connecting…</span>
                ) : (
                    'Connect'
                )}
            </Button>
        </SettingRow>
    );
};

type HostedProviderGroupViewProps = {
    draft: HostedProviderDraft;
    backendPreference: BackendSelection;
    configuredProvider: HostedProviderStatus;
    configurationPending: boolean;
    configurationError: string | null;
    backendQuestion: HostedBackendQuestion | null;
    onProviderChange: (provider: HostedProviderSelection) => void;
    onDraftChange: (patch: Partial<HostedProviderDraft>) => void;
    onSave: () => void;
    onRemove: () => void;
    onKeepQuestion: () => void;
    onAcceptQuestion: (question: HostedBackendQuestion) => void;
};

export const HostedProviderGroupView = ({
    draft,
    backendPreference,
    configuredProvider,
    configurationPending,
    configurationError,
    backendQuestion,
    onProviderChange,
    onDraftChange,
    onSave,
    onRemove,
    onKeepQuestion,
    onAcceptQuestion,
}: HostedProviderGroupViewProps): ReactElement => {
    const providerStatus = configuredProvider ? CONFIGURED_STATUS : NOT_CONFIGURED_STATUS;
    let configuredCaption: string | undefined;
    if (configuredProvider !== null) {
        configuredCaption = formatConfiguredCaption(configuredProvider);
    }

    return (
        <SettingGroup>
            <SettingRow label="Hosted Provider" caption={configuredCaption}>
                <DawStatusSelect
                    value={draft.provider}
                    onChange={(event) => {
                        if (isHostedProviderSelection(event.target.value)) {
                            onProviderChange(event.target.value);
                        }
                    }}
                    tone="inset"
                    className="min-w-0 flex-1"
                    aria-label="Hosted AI provider"
                    status={providerStatus}
                >
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                    <option value="openai-compatible">OpenAI-compatible</option>
                </DawStatusSelect>
                {configuredProvider !== null ? (
                    <Button
                        type="button"
                        variant="default"
                        size="sm"
                        lamp={false}
                        disabled={configurationPending}
                        onClick={onRemove}
                    >
                        Remove
                    </Button>
                ) : null}
            </SettingRow>
            <ModelConfigRows draft={draft} onDraftChange={onDraftChange} />
            <ApiKeyRow
                draft={draft}
                backendPreference={backendPreference}
                configurationPending={configurationPending}
                configurationError={configurationError}
                backendQuestion={backendQuestion}
                onDraftChange={onDraftChange}
                onSave={onSave}
                onKeepQuestion={onKeepQuestion}
                onAcceptQuestion={onAcceptQuestion}
            />
        </SettingGroup>
    );
};
