import { type ReactElement, type ReactNode, useId } from 'react';

import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { InviteCodeRow } from '../components/InviteCodeRow';

import { QrInvite } from './QrInvite';

function buttonLabel(pending: boolean, pendingText: string, idleText: string): ReactNode {
    if (pending) {
        return <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>{pendingText}</span>;
    }
    return idleText;
}

type BeforeInvitingSectionProps = {
    localName: string;
    joinInvite: string;
    isCreating: boolean;
    isJoining: boolean;
    onLocalNameChange: (value: string) => void;
    onJoinInviteChange: (value: string) => void;
    onCreate: () => void;
    onJoin: () => void;
};

export const BeforeInvitingSection = ({
    localName,
    joinInvite,
    isCreating,
    isJoining,
    onLocalNameChange,
    onJoinInviteChange,
    onCreate,
    onJoin,
}: BeforeInvitingSectionProps): ReactElement => {
    const nameInputId = useId();

    return (
        <>
            <div className="px-4">
                <label htmlFor={nameInputId} className="mb-[5px] block text-[11px] leading-[15px] text-text-tertiary">
                    Your name
                </label>
                <Input
                    id={nameInputId}
                    value={localName}
                    onChange={(event) => onLocalNameChange(event.target.value)}
                    placeholder="Your name"
                    className="h-[26px] rounded-[4px] px-[9px] py-0 text-xs leading-4"
                />
                <Button
                    variant="primary"
                    fullWidth
                    onClick={onCreate}
                    disabled={isCreating}
                    className="mt-3 h-9 text-sm font-normal"
                >
                    {buttonLabel(isCreating, 'Starting…', 'Start session')}
                </Button>
                <p className="mt-[9px] text-[11px] leading-[15px] text-pretty text-text-tertiary">
                    You host. The others join with an invite you send them.
                </p>
            </div>
            <div className="collab-hair mt-4" />
            <div className="px-4 pt-[14px] pb-4">
                <p className="mb-[9px] text-sm leading-[18px] font-normal text-text-primary">Join someone else</p>
                <div className="flex items-center gap-[6px]">
                    <Input
                        value={joinInvite}
                        onChange={(event) => onJoinInviteChange(event.target.value)}
                        placeholder="Paste their invite"
                        aria-label="Paste their invite"
                        className="h-[26px] min-w-0 flex-1 rounded-[4px] px-[9px] py-0 text-xs leading-4"
                    />
                    <Button
                        variant="default"
                        size="sm"
                        onClick={onJoin}
                        disabled={!joinInvite.trim() || isJoining}
                        className="h-[26px] shrink-0 px-[10px] text-xs font-medium"
                    >
                        {buttonLabel(isJoining, 'Creating…', 'Join')}
                    </Button>
                </div>
                <p className="mt-[9px] text-[11px] leading-[15px] text-pretty text-text-tertiary">
                    You get an answer to send back to them.
                </p>
            </div>
        </>
    );
};

type HostInviteStepOneProps = {
    hasPeers: boolean;
    inviteString: string;
    showQr: boolean;
    copiedInvite: boolean;
    isGeneratingInvite: boolean;
    onGenerateInvite: () => void;
    onShowQr: () => void;
    onCopyInvite: () => void;
};

const HostInviteStepOne = ({
    hasPeers,
    inviteString,
    showQr,
    copiedInvite,
    isGeneratingInvite,
    onGenerateInvite,
    onShowQr,
    onCopyInvite,
}: HostInviteStepOneProps): ReactElement => {
    let stepContent: ReactElement;
    if (inviteString) {
        let qrPreview: ReactElement | null = null;
        if (showQr) {
            qrPreview = (
                <div className="mt-[10px]">
                    <QrInvite inviteString={inviteString} />
                </div>
            );
        }
        stepContent = (
            <>
                <p className="text-text-primary">Send this invite</p>
                <div className="mt-[6px]">
                    <InviteCodeRow value={inviteString} copied={copiedInvite} onCopy={onCopyInvite} />
                </div>
                {qrPreview}
            </>
        );
    } else {
        stepContent = (
            <>
                <p className="text-text-primary">Send an invite</p>
                <div className="mt-[6px] flex gap-[6px]">
                    <Button
                        variant="default"
                        size="sm"
                        onClick={onGenerateInvite}
                        disabled={isGeneratingInvite}
                        className="h-[26px] px-[10px] text-xs font-medium text-text-primary"
                    >
                        {buttonLabel(isGeneratingInvite, 'Creating…', 'Create invite')}
                    </Button>
                    <Button
                        variant="default"
                        size="sm"
                        onClick={onShowQr}
                        disabled={isGeneratingInvite}
                        className="h-[26px] px-[10px] text-xs font-medium"
                    >
                        QR code
                    </Button>
                </div>
            </>
        );
    }

    return (
        <div className={cn('grid grid-cols-[22px_1fr]', hasPeers ? 'mt-3' : undefined)}>
            <span className="text-text-tertiary">1</span>
            <div className="min-w-0">{stepContent}</div>
        </div>
    );
};

type HostInviteSectionProps = {
    hasPeers: boolean;
    inviteString: string;
    showQr: boolean;
    copiedInvite: boolean;
    answerString: string;
    isGeneratingInvite: boolean;
    onGenerateInvite: () => void;
    onShowQr: () => void;
    onCopyInvite: () => void;
    onAnswerChange: (value: string) => void;
    onAcceptAnswer: () => void;
};

export const HostInviteSection = ({
    hasPeers,
    inviteString,
    showQr,
    copiedInvite,
    answerString,
    isGeneratingInvite,
    onGenerateInvite,
    onShowQr,
    onCopyInvite,
    onAnswerChange,
    onAcceptAnswer,
}: HostInviteSectionProps): ReactElement => (
    <>
        {hasPeers ? <div className="collab-hair mt-[10px]" /> : null}
        <div className={cn('px-4', hasPeers ? 'pt-[14px]' : undefined)}>
            {hasPeers ? (
                <p className="text-sm leading-[18px] font-normal text-text-primary">Invite another person</p>
            ) : null}
            <HostInviteStepOne
                hasPeers={hasPeers}
                inviteString={inviteString}
                showQr={showQr}
                copiedInvite={copiedInvite}
                isGeneratingInvite={isGeneratingInvite}
                onGenerateInvite={onGenerateInvite}
                onShowQr={onShowQr}
                onCopyInvite={onCopyInvite}
            />
            <div className="mt-3 grid grid-cols-[22px_1fr]">
                <span className="text-text-tertiary">2</span>
                <div className="min-w-0">
                    <p className="text-text-primary">Paste the answer you get back</p>
                    <div className="mt-[6px] flex items-center gap-[6px]">
                        <Input
                            value={answerString}
                            onChange={(event) => onAnswerChange(event.target.value)}
                            placeholder="Answer"
                            aria-label="Paste the answer you get back"
                            className="h-[26px] min-w-0 flex-1 rounded-[4px] px-[9px] py-0 text-xs leading-4"
                        />
                        <Button
                            variant="default"
                            size="sm"
                            onClick={onAcceptAnswer}
                            disabled={!answerString.trim()}
                            className="h-[26px] shrink-0 px-[10px] text-xs font-medium"
                        >
                            Accept
                        </Button>
                    </div>
                </div>
            </div>
            <p className="mt-3 pl-[22px] text-[11px] leading-[15px] text-pretty text-text-tertiary">
                One person at a time. Anyone with an invite can change the whole song.
            </p>
        </div>
    </>
);

type GuestAnswerSectionProps = {
    hostName: string | undefined;
    joinAnswer: string;
    copiedAnswer: boolean;
    onCopyAnswer: () => void;
};

export const GuestAnswerSection = ({
    hostName,
    joinAnswer,
    copiedAnswer,
    onCopyAnswer,
}: GuestAnswerSectionProps): ReactElement => {
    const heading = hostName ? `Send this answer to ${hostName}` : 'Send this answer to the host';
    const caption = hostName
        ? `You are connected as soon as ${hostName} accepts it.`
        : 'You are connected as soon as the host accepts it.';

    return (
        <>
            <div className="collab-hair mt-[10px]" />
            <div className="px-4 pt-[14px]">
                <p className="text-sm leading-[18px] font-normal text-text-primary">{heading}</p>
                <div className="mt-[9px]">
                    <InviteCodeRow value={joinAnswer} copied={copiedAnswer} onCopy={onCopyAnswer} />
                </div>
                <p className="mt-[9px] text-[11px] leading-[15px] text-pretty text-text-tertiary">{caption}</p>
            </div>
        </>
    );
};

type LeaveSessionFooterProps = {
    guestLost: boolean;
    isLeaving: boolean;
    leaveNote: string;
    onLeave: () => void;
};

export const LeaveSessionFooter = ({
    guestLost,
    isLeaving,
    leaveNote,
    onLeave,
}: LeaveSessionFooterProps): ReactElement => {
    const label = buttonLabel(isLeaving, 'Leaving…', 'Leave session');

    if (guestLost) {
        return (
            <>
                <div className="collab-hair mt-3" />
                <div className="px-4 pt-[14px] pb-4">
                    <Button
                        variant="default"
                        fullWidth
                        onClick={onLeave}
                        disabled={isLeaving}
                        className="h-8 text-xs font-medium text-text-primary"
                    >
                        {label}
                    </Button>
                    <p className="mt-[9px] text-[11px] leading-[15px] text-pretty text-text-tertiary">
                        Then you can go on working alone, or join again with a new invite.
                    </p>
                </div>
            </>
        );
    }

    return (
        <>
            <div className="collab-hair mt-4" />
            <div className="flex h-[58px] items-center gap-3 px-4">
                <Button
                    variant="default"
                    size="sm"
                    onClick={onLeave}
                    disabled={isLeaving}
                    className="h-[26px] shrink-0 px-[10px] text-xs font-medium"
                >
                    {label}
                </Button>
                <p className="min-w-0 text-[11px] leading-[15px] text-pretty text-text-tertiary">{leaveNote}</p>
            </div>
        </>
    );
};
