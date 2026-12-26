import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { voiceInputAvailabilityStore, voiceModelSetupStore, voiceStatusStore } from '#/modules/AiRuntime/stores';
import { downloadWhisperModel, toggleVoiceInput } from '#/modules/AiRuntime/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { VoiceButton } from '../../components/Transport/VoiceButton';

/** The command field's microphone, from the voice stores. */
export const PromptVoiceControl = (): ReactElement => {
    const voice = useStore(voiceStatusStore, { isListening: false, transcribing: false });
    const { hasVerifiedLocalModel } = useStore(voiceInputAvailabilityStore, { hasVerifiedLocalModel: false });
    const setupStatus = useStore(voiceModelSetupStore, { state: 'missing' });
    // The enable-voice affordance exists only on the desktop runtime, where a
    // verified download is possible; everywhere else an unavailable voice
    // input renders nothing.
    const enableVoiceSetupStatus = isDesktopRuntime() ? setupStatus : null;
    const enableVoice = (): void => {
        // The confirmation click in the setup popover IS the consent gesture.
        void downloadWhisperModel({ downloadConsent: true });
    };

    return (
        <VoiceButton
            isAvailable={hasVerifiedLocalModel}
            isListening={voice.isListening}
            isTranscribing={voice.transcribing}
            onToggle={toggleVoiceInput}
            setupStatus={enableVoiceSetupStatus}
            onEnableVoice={enableVoice}
        />
    );
};
