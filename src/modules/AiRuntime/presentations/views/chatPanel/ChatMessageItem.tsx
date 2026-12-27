import { type ReactElement } from 'react';

import { Bot, User, Zap } from 'lucide-react';

import { Row } from '#/components/layout';
import { SafeMarkdown } from '#/components/SafeMarkdown';
import { cn } from '#/utils/Styles/cn';

import { type ChatMessage } from '../../../models/Chat';

import { ChatMessageActions } from './ChatMessageActions';
import { ReasoningBlock } from './ReasoningBlock';

export type ChatMessageItemProps = {
    msg: ChatMessage;
    isGenerating: boolean;
    onConfirmPendingActions: (confirmationId: string) => void;
    onCancelPendingActions: (confirmationId: string) => void;
    onProposeSuggestion: (messageId: string) => void;
    onStopRun: (runId: string) => void;
};

type MessageAppearance = {
    icon: ReactElement;
    roleLabel: string;
    bubbleClassName: string;
    alignmentClassName: string;
};

function getMessageAppearance(msg: ChatMessage): MessageAppearance {
    let icon = <User className="size-3" />;
    if (msg.isCommandAction) {
        icon = <Zap className="size-3 text-emerald-400" />;
    } else if (msg.role === 'assistant') {
        icon = <Bot className="size-3 text-[var(--color-accent-lavender)]" />;
    }

    let roleLabel = 'You';
    if (msg.isCommandAction) {
        roleLabel = 'Action';
    } else if (msg.role === 'assistant') {
        roleLabel = 'Assistant';
    }

    let bubbleClassName = 'bg-surface-raised text-foreground border border-border/50 rounded-tl-sm w-full';
    if (msg.role === 'user') {
        bubbleClassName = 'bg-surface-recess text-text-primary border border-border rounded-tr-sm';
    } else if (msg.isCommandAction) {
        bubbleClassName = 'bg-emerald-500/10 text-foreground border border-emerald-500/20 rounded-tl-sm w-full';
    }

    let alignmentClassName = 'items-start';
    if (msg.role === 'user') {
        alignmentClassName = 'items-end';
    }
    return { icon, roleLabel, bubbleClassName, alignmentClassName };
}

function ChatMessageContent({ msg }: { msg: ChatMessage }): ReactElement {
    if (msg.role === 'assistant') {
        return (
            <div className="prose prose-invert prose-xs max-w-none prose-p:my-1.5 prose-pre:my-2 prose-pre:bg-black/40 prose-pre:border prose-pre:border-white/5 prose-a:text-[var(--color-accent-lavender)] hover:prose-a:text-[var(--color-accent-lavender)] prose-ul:my-1.5 prose-ul:pl-4 prose-li:my-0.5 prose-strong:text-[var(--color-accent-lavender)] prose-code:text-[var(--color-accent-lavender)] prose-code:bg-[var(--color-accent-lavender)]/10 prose-code:px-1 prose-code:rounded-sm">
                <SafeMarkdown>{msg.content}</SafeMarkdown>
                {msg.isStreaming && !!msg.content ? (
                    <span className="inline-block w-1.5 h-3.5 bg-[var(--color-accent-lavender)] ml-1 translate-y-[2px] animate-pulse" />
                ) : null}
            </div>
        );
    }
    return <span className="whitespace-pre-wrap break-words">{msg.content}</span>;
}

export function ChatMessageItem(props: ChatMessageItemProps): ReactElement {
    const { msg } = props;
    const appearance = getMessageAppearance(msg);
    return (
        <div className={cn('flex w-full flex-col', appearance.alignmentClassName)}>
            <Row gap={1.5} className="mb-1 opacity-70">
                {appearance.icon}
                <span className="text-[10px] font-medium tracking-wide">{appearance.roleLabel}</span>
            </Row>
            {/* Reasoning (collapsible) */}
            {msg.reasoning ? (
                <ReasoningBlock reasoning={msg.reasoning} isStreaming={msg.isStreaming && !msg.content} />
            ) : null}
            <div
                className={cn(
                    'text-xs px-3 py-2.5 rounded-lg max-w-[92%] leading-relaxed',
                    appearance.bubbleClassName,
                    msg.error && 'bg-destructive/10 border-edge-sheet text-destructive'
                )}
            >
                <ChatMessageContent msg={msg} />
                <ChatMessageActions {...props} />
            </div>
        </div>
    );
}
