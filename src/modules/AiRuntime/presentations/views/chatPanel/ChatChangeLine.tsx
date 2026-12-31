import { type KeyboardEvent, type ReactElement, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { revertAiActionGroup } from '../../../useCases/aiHistoryActions';
import { MAX_LISTED_CHANGES, type selectChatChangeLines } from '../../../useCases/selectChatChangeLines';

type ChangeLine = NonNullable<ReturnType<ReturnType<typeof selectChatChangeLines>['get']>>;
type AppliedLine = Extract<ChangeLine, { state: 'applied' }>;
type ChangeText = AppliedLine['summary'];

const LINE_NAMES = {
    applied: 'Change applied',
    undone: 'Change undone',
    altered: 'Change altered from history',
    unpaired: 'Change not undoable here',
    unlisted: 'Change no longer listed',
} satisfies Record<ChangeLine['state'], string>;

/** What a line says when it can claim neither that the change is in the song nor that it is not. */
const FOOTNOTES = {
    altered: 'Changed from the action history.',
    unpaired: "Can't be undone from here.",
    unlisted: 'No longer in the undo history.',
} satisfies Partial<Record<ChangeLine['state'], string>>;

const LINE_FOCUS_CLASS_NAME =
    'outline-none focus-visible:ring-1 focus-visible:ring-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:outline-[CanvasText]';

function readFullText({ name, detail }: ChangeText): string {
    return name === null ? detail : `${name}, ${detail}`;
}

/** Where the line is too narrow, a name is cut short and a value the change left never is. */
function ChangeWords({ text }: { text: ChangeText }): ReactElement {
    return (
        <span title={readFullText(text)} className="flex min-w-0 flex-1">
            {text.name === null ? null : (
                <>
                    <span className="truncate">{text.name}</span>
                    <span className="shrink-0 whitespace-pre">, </span>
                </>
            )}
            <span className={text.statesValue ? 'shrink-0' : 'truncate'}>{text.detail}</span>
        </span>
    );
}

function UndoKey({ group, change }: { group: AppliedLine['group']; change: string }): ReactElement {
    const buttonRef = useRef<HTMLButtonElement>(null);
    const [isRunning, setIsRunning] = useState(false);

    // The key leaves the line once its change is undone; a focus it held stays on the line.
    useLayoutEffect(() => {
        const button = buttonRef.current;
        return () => {
            if (document.activeElement === button) {
                button?.closest<HTMLElement>('[data-change-line]')?.focus();
            }
        };
    }, []);

    function handleClick(): void {
        if (isRunning) {
            return;
        }
        setIsRunning(true);
        void revertAiActionGroup(group).finally(() => setIsRunning(false));
    }

    return (
        <Button
            ref={buttonRef}
            variant="bare"
            size="bare"
            type="button"
            onClick={handleClick}
            aria-label={`Undo ${change}`}
            aria-disabled={isRunning}
            className={`-mx-[3px] h-[26px] gap-[5px] rounded-sm px-[3px] text-xs leading-4 text-text-secondary hover:text-text-primary ${FORCED_EDGE_CLASS_NAME} forced-colors:focus-visible:outline-solid`}
        >
            <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeLinecap="butt"
                strokeLinejoin="round"
                className="icon-line size-3.5"
            >
                <path d="M6 9.4 2.7 6.1 6 2.8M2.7 6.1H9.6A3.65 3.65 0 0 1 9.6 13.4H7.4" />
            </svg>
            Undo
        </Button>
    );
}

function ChangeList({ changes }: { changes: AppliedLine['changes'] }): ReactElement {
    const unlistedCount = changes.length - MAX_LISTED_CHANGES;
    return (
        <ul className="pl-3.5 text-text-tertiary">
            {changes.slice(0, MAX_LISTED_CHANGES).map((change) => (
                <li key={change.id} className="flex">
                    <ChangeWords text={change.text} />
                </li>
            ))}
            {unlistedCount > 0 ? <li>{`${unlistedCount} more`}</li> : null}
        </ul>
    );
}

/** One sentence on one row, cut short where the panel is narrow with the whole of it in its title. */
function LineNote({ words, className = '' }: { words: string; className?: string }): ReactElement {
    return (
        <p title={words} className={`truncate text-text-tertiary ${className}`}>
            {words}
        </p>
    );
}

function AppliedChange({ line }: { line: AppliedLine }): ReactElement {
    return (
        <>
            <div className="flex h-[26px] items-center gap-3">
                <span className="inline-flex shrink-0 items-center gap-[7px] text-text-primary">
                    <span
                        aria-hidden="true"
                        className="size-[7px] rounded-full bg-(--color-lamp-line-play) forced-colors:bg-[CanvasText]"
                    />
                    Applied
                </span>
                <span className="flex min-w-0 flex-1 text-text-tertiary">
                    <ChangeWords text={line.summary} />
                </span>
                {line.changedSince ? null : <UndoKey group={line.group} change={readFullText(line.summary)} />}
            </div>
            {line.changedSince ? <LineNote words="Changed since, so it can't be undone here." /> : null}
            {line.changes.length > 1 ? <ChangeList changes={line.changes} /> : null}
        </>
    );
}

/** The line speaks for the song only while nothing has moved or been added since the request. */
function readUndoneWords(line: Extract<ChangeLine, { state: 'undone' }>): string {
    if (line.changedSince) {
        return 'Undone. Changed again since.';
    }
    if (line.laterChangeStands) {
        return 'Undone.';
    }
    return 'Undone, your song is as it was';
}

function ChangeState({ line }: { line: ChangeLine }): ReactElement {
    if (line.state === 'applied') {
        return <AppliedChange line={line} />;
    }
    if (line.state === 'undone') {
        const words = readUndoneWords(line);
        return (
            <p className="mt-[3px] flex items-center gap-[7px] text-text-tertiary">
                <span
                    aria-hidden="true"
                    className="size-[7px] shrink-0 rounded-full border border-(--color-choice-idle)"
                />
                <span title={words} className="truncate">
                    {words}
                </span>
            </p>
        );
    }
    return <LineNote words={FOOTNOTES[line.state]} className="mt-[3px]" />;
}

/** The window shortcuts delete the selection on these keys unless the focused element claims them. */
function claimDestructiveKeys(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
    }
}

export function ChatChangeLine({ line }: { line: ChangeLine }): ReactElement {
    return (
        <div
            role="group"
            aria-label={LINE_NAMES[line.state]}
            data-change-line=""
            tabIndex={-1}
            onKeyDown={claimDestructiveKeys}
            className={`-mx-[3px] rounded-sm px-[3px] text-xs leading-4 font-medium ${LINE_FOCUS_CLASS_NAME}`}
        >
            <ChangeState line={line} />
        </div>
    );
}
