import { type ComponentProps, type ReactElement } from 'react';

import { SafeMarkdown } from '#/components/SafeMarkdown';

import { type ChatMessage } from '../../../models/Chat';

import { ChatChangeLine } from './ChatChangeLine';
import { ChatMessageActions } from './ChatMessageActions';
import { type ChatMessageItemProps } from './chatMessageItemProps';
import { ReasoningBlock } from './ReasoningBlock';

export type { ChatMessageItemProps } from './chatMessageItemProps';

type ChangeLine = ComponentProps<typeof ChatChangeLine>['line'];

// A request whose reply was undone goes quiet with it: the reply is the sibling right after it.
const REQUEST_CLASS_NAME =
    'text-sm leading-5 text-text-primary [div:has(+[data-change-state=undone])>&]:text-text-tertiary';
const ANSWER_CLASS_NAME = 'text-xs leading-normal text-text-secondary';

const MARKDOWN_CLASS_NAME = [
    'break-words [&>*+*]:mt-1.5',
    '[&_ul]:list-disc [&_ul]:pl-4 [&_ol]:list-decimal [&_ol]:pl-4 [&_li+li]:mt-0.5',
    '[&_a]:text-text-primary [&_a]:underline [&_strong]:text-text-primary',
    '[&_h1]:text-text-primary [&_h2]:text-text-primary [&_h3]:text-text-primary [&_h4]:text-text-primary',
    '[&_code]:daw-recess [&_code]:rounded-micro [&_code]:px-1',
    '[&_pre]:daw-recess [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:px-2 [&_pre]:py-1.5',
    '[&_pre_code]:bg-transparent [&_pre_code]:px-0 [&_pre_code]:shadow-none',
    '[&_blockquote]:border-l [&_blockquote]:border-border-soft [&_blockquote]:pl-2',
    '[&_th]:pr-2 [&_th]:text-left [&_td]:pr-2',
].join(' ');

function getRoleLabel(msg: ChatMessage): string {
    if (msg.isCommandAction) {
        return 'Action';
    }
    if (msg.role === 'assistant') {
        return 'Assistant';
    }
    return 'You';
}

function ChatMessageContent({ msg }: { msg: ChatMessage }): ReactElement {
    if (msg.role === 'assistant') {
        return (
            <div>
                <div className={MARKDOWN_CLASS_NAME}>
                    <SafeMarkdown>{msg.content}</SafeMarkdown>
                </div>
                {msg.isStreaming && !!msg.content ? (
                    <span className="inline-block w-1.5 h-3.5 bg-text-primary ml-1 translate-y-[2px] animate-pulse" />
                ) : null}
            </div>
        );
    }
    return <span className="whitespace-pre-wrap break-words">{msg.content}</span>;
}

/** A line that can claim neither applied nor undone is a footnote: the reply keeps its report and leads. */
function isFootnote(change: ChangeLine | undefined): boolean {
    return change?.state === 'altered' || change?.state === 'unlisted';
}

/** The line stands in for a plain apply report only while nothing the report says would be lost. */
function isSaidByChangeLine(msg: ChatMessage, change: ChangeLine | undefined): boolean {
    if (change === undefined || isFootnote(change)) {
        return false;
    }
    if (change.state === 'applied' && !change.saysReport) {
        return false;
    }
    return msg.content === msg.plainApplyReport;
}

function ChatMessageBody({ msg, change }: { msg: ChatMessage; change: ChangeLine | undefined }): ReactElement | null {
    if (isSaidByChangeLine(msg, change)) {
        return null;
    }
    // A reply that changed the project did not fail, whatever warning it carries.
    if (!msg.error || change !== undefined) {
        return <ChatMessageContent msg={msg} />;
    }
    return (
        <div className="flex items-start gap-[7px]">
            <span
                aria-hidden="true"
                className="daw-led mt-[5.5px] size-[7px] shrink-0 rounded-full [--lamp:var(--color-lamp-record)]"
            />
            <span className="sr-only">Failed</span>
            <div className="min-w-0 flex-1">
                <ChatMessageContent msg={msg} />
            </div>
        </div>
    );
}

export function ChatMessageItem({
    followsAnswer,
    change,
    ...props
}: ChatMessageItemProps & { followsAnswer: boolean; change: ChangeLine | undefined }): ReactElement {
    const { msg } = props;
    const textClassName = msg.role === 'user' ? REQUEST_CLASS_NAME : ANSWER_CLASS_NAME;
    const separationClassName = followsAnswer ? 'mt-2' : '';
    const followsReply = isFootnote(change);
    const body = (
        <div className={textClassName}>
            <ChatMessageBody msg={msg} change={change} />
        </div>
    );
    return (
        <div data-change-state={change?.state} className={`relative flex w-full flex-col ${separationClassName}`}>
            <span className="sr-only">{getRoleLabel(msg)}</span>
            {/* Reasoning (collapsible) */}
            {msg.reasoning ? (
                <ReasoningBlock reasoning={msg.reasoning} isStreaming={msg.isStreaming && !msg.content} />
            ) : null}
            {/* The line keeps one slot and the reply moves around it, so a focus the line holds stays. */}
            {followsReply ? body : null}
            {change === undefined ? null : <ChatChangeLine line={change} />}
            {followsReply ? null : body}
            <div className="text-xs leading-relaxed text-foreground">
                <ChatMessageActions {...props} />
            </div>
        </div>
    );
}
