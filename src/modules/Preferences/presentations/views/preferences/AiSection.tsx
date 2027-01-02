import { type ChangeEvent, type ReactElement, useId, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';
import { useStore } from '#/infra/store/useStore';
import { aiBackendPreferenceStore, hostedLlmProviderStatusStore, llmStatusStore } from '#/modules/AiRuntime/stores';
import {
    configureCloudProvider,
    removeCloudProvider,
    resolveBackend,
    setAiBackendPreference,
} from '#/modules/AiRuntime/useCases';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { hostedBackendQuestionIdentity } from '../../../models/Preferences';
import { admitHostedBackendQuestion } from '../../../useCases/admitHostedBackendQuestion';
import { forgetHostedBackendQuestion } from '../../../useCases/forgetHostedBackendQuestion';
import { PreferencesPage } from '../PreferencesPage';
import { SettingGroup, SettingRow } from '../preferencesShared';

import {
    type BackendSelection,
    buildDraftThinking,
    createInitialDraft,
    createProviderSwitchDraft,
    getProviderLabel,
    type HostedProviderDraft,
    HostedProviderGroupView,
    type HostedProviderSelection,
    type HostedProviderStatus,
} from './AiHostedProviderFields';
import { AiLocalToolsGroups } from './AiLocalToolsGroups';
import { type HostedBackendQuestion } from './HostedBackendQuestionPrompt';

type SelectedBackendInput = {
    backend: 'webllm' | 'cloud' | 'none';
    preference: 'auto' | BackendSelection;
    hostedProvidersAvailable: boolean;
};

function isBackendSelection(value: string): value is BackendSelection {
    return value === 'auto' || value === 'webllm' || value === 'cloud';
}

function getSelectedBackend({ backend, preference, hostedProvidersAvailable }: SelectedBackendInput): BackendSelection {
    if (preference === 'webllm' && !MODEL_RELEASE_ADMISSION.webLlm) {
        return 'auto';
    }
    if (preference === 'cloud' && !hostedProvidersAvailable) {
        return 'auto';
    }
    if (preference !== 'auto') {
        return preference;
    }
    if (backend === 'webllm') {
        return backend;
    }
    if (backend === 'cloud' && hostedProvidersAvailable) {
        return backend;
    }
    return 'auto';
}

function getActiveBackendLabel(backend: 'webllm' | 'cloud' | 'none', configuredProvider: HostedProviderStatus): string {
    if (backend === 'cloud') {
        if (configuredProvider) {
            return `Cloud (${getProviderLabel(configuredProvider.provider)})`;
        }
        return 'Cloud (Hosted)';
    }
    if (backend === 'webllm') {
        return 'Browser (WebLLM)';
    }
    return 'None';
}

const ExecutionBackendGroup = ({
    selectedBackend,
    hostedProvidersAvailable,
    activeBackendText,
    onBackendChange,
}: {
    selectedBackend: BackendSelection;
    hostedProvidersAvailable: boolean;
    activeBackendText: string;
    onBackendChange: (event: ChangeEvent<HTMLSelectElement>) => void;
}): ReactElement => {
    const backendFactId = useId();
    const backendFactText = MODEL_RELEASE_ADMISSION.webLlm
        ? 'Automatic uses WebLLM in this browser only. Local models answer questions in chat; select a hosted provider explicitly to edit the project.'
        : 'No local language model is admitted in this release. Hosted providers remain desktop-only.';

    return (
        <SettingGroup>
            <SettingRow label="Backend" info={{ id: backendFactId, text: backendFactText }}>
                <DawCompactSelect
                    value={selectedBackend}
                    onChange={onBackendChange}
                    size="slot"
                    tone="inset"
                    className="min-w-0 flex-1"
                    aria-label="AI execution backend"
                    aria-describedby={backendFactId}
                >
                    <option value="auto">Automatic</option>
                    {MODEL_RELEASE_ADMISSION.webLlm ? <option value="webllm">Browser WebLLM</option> : null}
                    {hostedProvidersAvailable ? <option value="cloud">Hosted provider</option> : null}
                </DawCompactSelect>
            </SettingRow>
            <SettingRow label="Active Backend">
                <span className="text-xs leading-[26px] text-text-primary">{activeBackendText}</span>
            </SettingRow>
        </SettingGroup>
    );
};

// Automatic never sends a request to a hosted provider, so a provider saved under it would go
// unused without a word; the user is asked once per provider whether to select it. The selector
// stays editable while a save is pending, so it is read as it is when the save completes.
// A shown question always names the provider currently saved, so every save drops it first.
function resolveHostedBackendQuestion(draft: HostedProviderDraft): HostedBackendQuestion | null {
    if ((aiBackendPreferenceStore.value ?? 'auto') !== 'auto') {
        return null;
    }
    const identity = hostedBackendQuestionIdentity({ provider: draft.provider, baseUrl: draft.baseUrl });
    if (!admitHostedBackendQuestion(identity)) {
        return null;
    }
    return { identity, providerLabel: getProviderLabel(draft.provider) };
}

function buildCloudProviderPayload(draft: HostedProviderDraft) {
    return {
        provider: draft.provider,
        model: draft.model,
        baseUrl: draft.provider === 'openai-compatible' ? draft.baseUrl : undefined,
        authentication: draft.authentication,
        apiKey: draft.apiKey,
        reasoningEffort:
            draft.provider === 'openai' && draft.reasoningEffort !== '' ? draft.reasoningEffort : undefined,
        thinking: buildDraftThinking(draft),
    };
}

function useHostedProviderSession(configuredProvider: HostedProviderStatus) {
    const [draft, setDraft] = useState<HostedProviderDraft>(() => createInitialDraft(configuredProvider));
    const [configurationError, setConfigurationError] = useState<string | null>(null);
    const [configurationPending, setConfigurationPending] = useState(false);
    const [backendQuestion, setBackendQuestion] = useState<HostedBackendQuestion | null>(null);

    const patchDraft = (patch: Partial<HostedProviderDraft>): void => {
        setDraft((current) => ({ ...current, ...patch }));
        setConfigurationError(null);
    };

    const switchProvider = (nextProvider: HostedProviderSelection): void => {
        setDraft(createProviderSwitchDraft(nextProvider));
        setConfigurationError(null);
    };

    const saveHostedProvider = async (): Promise<void> => {
        setConfigurationPending(true);
        try {
            await configureCloudProvider(buildCloudProviderPayload(draft));
            setConfigurationError(null);
            setDraft((current) => ({ ...current, apiKey: '' }));
            setBackendQuestion(resolveHostedBackendQuestion(draft));
        } catch (error) {
            setConfigurationError(error instanceof Error ? error.message : 'Hosted provider configuration failed');
        } finally {
            setConfigurationPending(false);
        }
    };

    const removeHostedProvider = async (): Promise<void> => {
        setConfigurationPending(true);
        try {
            await removeCloudProvider();
            setBackendQuestion(null);
            setConfigurationError(null);
            setDraft((current) => ({ ...current, apiKey: '' }));
        } catch (error) {
            setConfigurationError(error instanceof Error ? error.message : 'Hosted provider removal failed');
        } finally {
            setConfigurationPending(false);
        }
    };

    return {
        draft,
        configurationError,
        configurationPending,
        backendQuestion,
        patchDraft,
        switchProvider,
        saveHostedProvider,
        removeHostedProvider,
        keepQuestion: () => setBackendQuestion(null),
        acceptQuestion: (question: HostedBackendQuestion) => {
            setAiBackendPreference('cloud');
            forgetHostedBackendQuestion(question.identity);
            setBackendQuestion(null);
        },
    };
}

type HostedProviderSession = ReturnType<typeof useHostedProviderSession>;

type HostedProviderSectionProps = {
    hostedProvidersAvailable: boolean;
    backendPreference: BackendSelection;
    configuredProvider: HostedProviderStatus;
    session: HostedProviderSession;
};

const HostedProviderSection = ({
    hostedProvidersAvailable,
    backendPreference,
    configuredProvider,
    session,
}: HostedProviderSectionProps): ReactElement => {
    if (!hostedProvidersAvailable) {
        return (
            <SettingGroup>
                <SettingRow label="Hosted Provider">
                    <span className="text-xs leading-[26px] text-choice-idle">
                        Hosted providers require the desktop app. Web builds never accept provider credentials.
                    </span>
                </SettingRow>
            </SettingGroup>
        );
    }

    return (
        <HostedProviderGroupView
            draft={session.draft}
            backendPreference={backendPreference}
            configuredProvider={configuredProvider}
            configurationPending={session.configurationPending}
            configurationError={session.configurationError}
            backendQuestion={session.backendQuestion}
            onProviderChange={session.switchProvider}
            onDraftChange={session.patchDraft}
            onSave={() => {
                void session.saveHostedProvider();
            }}
            onRemove={() => {
                void session.removeHostedProvider();
            }}
            onKeepQuestion={session.keepQuestion}
            onAcceptQuestion={session.acceptQuestion}
        />
    );
};

export const AiSection = (): ReactElement => {
    const backendPreference = useStore(aiBackendPreferenceStore, 'auto');
    const configuredProvider = useStore(hostedLlmProviderStatusStore, null);
    const llmStatus = useStore(llmStatusStore, { state: 'idle' });
    const session = useHostedProviderSession(configuredProvider);
    const hostedProvidersAvailable = getPlatformCapabilities().isDesktopApp;
    let backend: 'webllm' | 'cloud' | 'none';
    if (llmStatus.state === 'ready') {
        backend = llmStatus.backend;
    } else {
        backend = resolveBackend();
    }
    const selectedBackend = getSelectedBackend({
        backend,
        preference: backendPreference,
        hostedProvidersAvailable,
    });

    const handleBackendChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        if (isBackendSelection(event.target.value)) {
            setAiBackendPreference(event.target.value);
        }
    };

    return (
        <PreferencesPage title="AI">
            <div>
                <ExecutionBackendGroup
                    selectedBackend={selectedBackend}
                    hostedProvidersAvailable={hostedProvidersAvailable}
                    activeBackendText={getActiveBackendLabel(backend, configuredProvider)}
                    onBackendChange={handleBackendChange}
                />
                <HostedProviderSection
                    hostedProvidersAvailable={hostedProvidersAvailable}
                    backendPreference={backendPreference}
                    configuredProvider={configuredProvider}
                    session={session}
                />
                <AiLocalToolsGroups />
            </div>
        </PreferencesPage>
    );
};
