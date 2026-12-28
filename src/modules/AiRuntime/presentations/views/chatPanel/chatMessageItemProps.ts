import { type ChatMessage } from '../../../models/Chat';

export type ChatMessageItemProps = {
    msg: ChatMessage;
    isGenerating: boolean;
    onConfirmPendingActions: (confirmationId: string) => void;
    onCancelPendingActions: (confirmationId: string) => void;
    onProposeSuggestion: (messageId: string) => void;
    onStopRun: (runId: string) => void;
};
