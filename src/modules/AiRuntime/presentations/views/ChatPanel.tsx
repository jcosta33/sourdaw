import { type CSSProperties, type ReactElement, type ReactNode, useEffect } from 'react';

import { useStore } from '#/infra/store/useStore';
import { agentSectionRenderArtifactStore } from '#/modules/AudioRendering/stores';
import { capabilityStore } from '#/modules/BrowserAi/stores';

import { agentRunStore } from '../../stores/agentRunStore';
import { chatStore } from '../../stores/chatStore';
import { selectAgentRunPendingEffectRecoveries } from '../../stores/selectAgentRunPendingEffectRecoveries';
import { selectPreparedStemImportManualRepairs } from '../../stores/selectPreparedStemImportManualRepairs';
import { agentRunControls } from '../../useCases/getAgentRunControlProjection';
import { isLlmAvailable } from '../../useCases/llmOrchestration/backendResolution/isLlmAvailable';
import { retryBrowserAiCapabilityCheck } from '../../useCases/retryBrowserAiCapabilityCheck';
import { selectRetainedSectionRenderManualReviews } from '../../useCases/selectRetainedSectionRenderManualReviews';

import { ChatPanelView } from './chatPanel/ChatPanelView';
import { useChatPanelController } from './chatPanel/useChatPanelController';

type ChatPanelProps = {
    style?: CSSProperties;
    /** The composer's model field; the shell supplies it, since it owns the model menu. */
    modelSlot?: ReactNode;
};

export const ChatPanel = ({ style, modelSlot }: ChatPanelProps): ReactElement => {
    // Backend availability reads the subscribed BrowserAi runtime state.
    'use no memo';

    const chatState = useStore(chatStore, {
        messages: [],
        isGenerating: false,
        chatMode: 'chat',
        enableReasoning: false,
    });
    const agentRunState = useStore(agentRunStore, { schemaVersion: 1, runs: [] });
    useStore(agentSectionRenderArtifactStore, { artifacts: [] });
    const capabilityState = useStore(capabilityStore, { phase: 'idle' });
    const decisionRuns = agentRunControls.listDecisions();
    const pendingEffectContinuations = selectAgentRunPendingEffectRecoveries(agentRunState);
    const preparedStemManualRepairs = selectPreparedStemImportManualRepairs(agentRunState);
    const retainedSectionRenderManualReviews = selectRetainedSectionRenderManualReviews(agentRunState);
    const llmAvailable = isLlmAvailable();
    const isCheckingLlmAvailability = capabilityState.phase === 'idle' || capabilityState.phase === 'detecting';
    const controller = useChatPanelController({ chatState, decisionRuns });

    useEffect(() => {
        if (capabilityStore.value?.phase === 'timed-out') {
            void retryBrowserAiCapabilityCheck();
        }
    }, []);

    return (
        <ChatPanelView
            style={style}
            modelSlot={modelSlot}
            chatState={chatState}
            controller={controller}
            decisionRuns={decisionRuns}
            pendingEffectContinuations={pendingEffectContinuations}
            preparedStemManualRepairs={preparedStemManualRepairs}
            retainedSectionRenderManualReviews={retainedSectionRenderManualReviews}
            llmAvailable={llmAvailable}
            isCheckingLlmAvailability={isCheckingLlmAvailability}
        />
    );
};
