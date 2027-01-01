import { type ReactElement, useId } from 'react';

import { CapabilityReportPanel, ModelManagerPanel } from '#/modules/BrowserAi/presentations/views';

import { SettingGroup, SettingRow } from '../preferencesShared';

const BROWSER_AI_FACT = 'Kokoro vocal previews run locally in the browser. No server required.';
const MODELS_FACT =
    'Violin to Tenor Saxophone: monophonic synthesis, Google Research, 4.1 MB each. ' +
    'Kokoro: vocal scratch tracks, 21 voices, hexgrad, Apache 2.0.';
const AUDIO_ANALYSIS_FACT = 'Runs entirely in the browser. No API key required.';
const ANALYSIS_LIST_CLASS_NAME =
    'grid w-full min-w-0 grid-cols-[1fr_auto] gap-x-4 text-xs leading-6 text-text-secondary';

/** The AI page's groups for what runs in the browser. None of them depends on the hosted provider. */
export const AiLocalToolsGroups = (): ReactElement => {
    const browserAiFactId = useId();
    const modelsFactId = useId();
    const audioAnalysisFactId = useId();

    return (
        <>
            <SettingGroup>
                <SettingRow label="Browser AI" info={{ id: browserAiFactId, text: BROWSER_AI_FACT }}>
                    <CapabilityReportPanel />
                </SettingRow>
            </SettingGroup>
            <SettingGroup>
                <SettingRow label="Models" info={{ id: modelsFactId, text: MODELS_FACT }}>
                    <ModelManagerPanel />
                </SettingRow>
            </SettingGroup>
            <SettingGroup>
                <SettingRow label="Audio Analysis" info={{ id: audioAnalysisFactId, text: AUDIO_ANALYSIS_FACT }}>
                    <dl className={ANALYSIS_LIST_CLASS_NAME}>
                        <dt>Polyphonic MIDI</dt>
                        <dd className="text-right text-text-primary">@spotify/basic-pitch</dd>
                        <dt>Pitch Detection</dt>
                        <dd className="text-right text-text-primary">pitchy (McLeod)</dd>
                        <dt>Feature Extraction</dt>
                        <dd className="text-right text-text-primary">meyda</dd>
                    </dl>
                </SettingRow>
            </SettingGroup>
        </>
    );
};
