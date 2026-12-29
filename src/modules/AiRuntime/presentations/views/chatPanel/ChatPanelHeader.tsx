import { type ReactElement, type ReactNode } from 'react';

import { Bot, Trash2, X } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { toggleChat } from '../../../useCases/aiPanelActions/toggleChat';
import { clearChatThread } from '../../../useCases/clearChatThread';

export function ChatPanelHeader({
    isGenerating,
    llmAvailable,
    isCheckingLlmAvailability,
    routeBadge,
}: {
    isGenerating: boolean;
    llmAvailable: boolean;
    isCheckingLlmAvailability: boolean;
    routeBadge?: ReactNode;
}): ReactElement {
    return (
        <DawHeaderBand
            sticky
            className="h-10 px-3"
            title={
                <Row as="span" gap={1.5}>
                    <Bot className="size-3.5 text-[var(--color-accent-lavender)]" />
                    AI Chat
                </Row>
            }
            titleClassName="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
            actions={
                <Row gap={1}>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={clearChatThread}
                        className="text-muted-foreground hover:text-foreground hover:bg-muted"
                        title="Clear Chat History"
                        aria-label="Clear chat history"
                        disabled={isGenerating}
                    >
                        <Trash2 className="size-3.5" />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={toggleChat}
                        className="text-muted-foreground hover:text-foreground hover:bg-muted"
                        title="Close Chat Panel"
                        aria-label="Close chat panel"
                    >
                        <X className="size-3.5" />
                    </Button>
                </Row>
            }
        >
            {llmAvailable ? (
                routeBadge
            ) : (
                <span className="ml-1 rounded-sm border border-edge-sheet bg-destructive/10 px-1.5 py-[2px] text-[11px] capitalize tracking-normal text-destructive">
                    {isCheckingLlmAvailability ? 'Checking AI availability' : 'AI Not Available'}
                </span>
            )}
        </DawHeaderBand>
    );
}
