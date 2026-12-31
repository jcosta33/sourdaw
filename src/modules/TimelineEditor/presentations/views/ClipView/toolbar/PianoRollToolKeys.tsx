import { type KeyboardEvent, type ReactElement, type Ref, useId, useRef, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { CHORD_TYPE_KEYS } from '#/modules/MIDI/useCases';
import { cn } from '#/utils/Styles/cn';

import { TOOL_ROW_PART_WIDTH } from '../../../helpers/fitPianoRollToolbar';
import { type PianoRollChordType } from '../../../hooks/pianoRollInteractions/interactionModel';
import { TOOL_SLOT_CLASS_NAME } from '../toolSlotClassName';

import { ChordIcon, LassoIcon, PaintIcon, SelectIcon, StepInputIcon } from './PianoRollToolIcons';

export type PianoRollTool = 'select' | 'paint' | 'chord' | 'lasso' | 'step';

type ToolEntry = { tool: PianoRollTool; name: string; icon: ReactElement; testId: string };

const TOOLS: readonly ToolEntry[] = [
    { tool: 'select', name: 'Select', icon: <SelectIcon />, testId: 'toolbar-select' },
    { tool: 'paint', name: 'Paint', icon: <PaintIcon />, testId: 'toolbar-paint' },
    { tool: 'chord', name: 'Chord', icon: <ChordIcon />, testId: 'toolbar-chord' },
    { tool: 'lasso', name: 'Lasso', icon: <LassoIcon />, testId: 'toolbar-lasso' },
    { tool: 'step', name: 'Step input', icon: <StepInputIcon />, testId: 'toolbar-step-input' },
];

/** The arrows move the focus along the group; choosing takes Space, Enter or a click. */
function moveToolFocus(event: KeyboardEvent<HTMLButtonElement>, tool: PianoRollTool): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') {
        return;
    }
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const index = TOOLS.findIndex((entry) => entry.tool === tool);
    const radios = event.currentTarget
        .closest('[role="radiogroup"]')
        ?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[(index + direction + TOOLS.length) % TOOLS.length]?.focus();
}

/** One key of the group takes Tab, so that Tab leaves the group from whichever key the arrows reached. */
type TabStopProps = {
    tabStop: boolean;
    onFocus: () => void;
};

type ToolKeyProps = TabStopProps & {
    entry: ToolEntry;
    chosen: boolean;
    onChoose: () => void;
    /** The chord type the chosen Chord key shows, and the list it opens. */
    chordList?: { chordType: PianoRollChordType; listId: string; open: boolean; onOpen: () => void };
    ref?: Ref<HTMLButtonElement>;
};

/** What the key is called, and what its tooltip says. */
function toolKeyWords(name: string, chordList: ToolKeyProps['chordList']): { label: string; tooltip: string } {
    if (!chordList) {
        return { label: name, tooltip: name };
    }
    return { label: `${name}, ${chordList.chordType}`, tooltip: `${name}: press again to choose the type` };
}

function ToolKey({ entry, chosen, tabStop, onFocus, onChoose, chordList, ref }: ToolKeyProps): ReactElement {
    const press = chordList?.onOpen ?? onChoose;
    const { label, tooltip } = toolKeyWords(entry.name, chordList);
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    ref={ref}
                    type="button"
                    variant="ghost"
                    size={chordList ? 'sm' : 'icon-sm'}
                    lamp={false}
                    style={{ width: chordList ? TOOL_ROW_PART_WIDTH.chordKey : TOOL_ROW_PART_WIDTH.toolKey }}
                    role="radio"
                    aria-checked={chosen}
                    // With the mark and the list's id the app's keys can tell that the pointer opened it from here.
                    data-popup-open={chordList?.open ? '' : undefined}
                    aria-controls={chordList?.open ? chordList.listId : undefined}
                    aria-label={label}
                    tabIndex={tabStop ? 0 : -1}
                    data-testid={entry.testId}
                    data-tool-control=""
                    onFocus={onFocus}
                    onClick={press}
                    onKeyDown={(event) => {
                        if (chordList && event.key === 'ArrowDown') {
                            event.preventDefault();
                            chordList.onOpen();
                            return;
                        }
                        moveToolFocus(event, entry.tool);
                    }}
                >
                    {entry.icon}
                    {chordList ? (
                        <>
                            <span>{chordList.chordType}</span>
                            <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
                        </>
                    ) : null}
                </Button>
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
    );
}

type ChordTypeChoiceProps = {
    chordType: PianoRollChordType;
    onChordTypeChange: (chordType: PianoRollChordType) => void;
};

/** The chord types as a radio group, in whichever menu the tools are chosen from. */
function ChordTypeChoice({ chordType, onChordTypeChange }: ChordTypeChoiceProps): ReactElement {
    const chooseType = (value: string): void => {
        const next = CHORD_TYPE_KEYS.find((candidate) => candidate === value);
        if (next !== undefined) {
            onChordTypeChange(next);
        }
    };

    return (
        <DropdownMenuRadioGroup
            value={chordType}
            onValueChange={chooseType}
            aria-label="Chord type"
            data-testid="toolbar-chord-type"
        >
            {CHORD_TYPE_KEYS.map((type) => (
                <DropdownMenuRadioItem key={type} value={type} data-tool-control="">
                    {type}
                </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
    );
}

type ChordKeyProps = ChordTypeChoiceProps & Omit<ToolKeyProps, 'chordList' | 'ref'>;

function ChordKey({ chordType, onChordTypeChange, ...keyProps }: ChordKeyProps): ReactElement {
    const { chosen } = keyProps;
    const [open, setOpen] = useState(false);
    const keyRef = useRef<HTMLButtonElement>(null);
    const listId = useId();

    return (
        <span className="relative">
            <ToolKey
                {...keyProps}
                ref={keyRef}
                chordList={chosen ? { chordType, listId, open, onOpen: () => setOpen(true) } : undefined}
            />
            <DropdownMenu open={open} onOpenChange={setOpen}>
                {/* Only places the list: the key itself opens it, and only once Chord is chosen. */}
                <DropdownMenuTrigger asChild>
                    <span aria-hidden="true" className="pointer-events-none absolute inset-0" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    id={listId}
                    align="start"
                    aria-label="Chord type"
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        keyRef.current?.focus();
                    }}
                >
                    <ChordTypeChoice chordType={chordType} onChordTypeChange={onChordTypeChange} />
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

type PianoRollToolKeysProps = ChordTypeChoiceProps & {
    tool: PianoRollTool;
    onChooseTool: (tool: PianoRollTool) => void;
};

/** The five tools as one key over a menu, for a row too narrow for five. */
function ToolMenuKey({ tool, onChooseTool, chordType, onChordTypeChange }: PianoRollToolKeysProps): ReactElement {
    const chosen = TOOLS.find((entry) => entry.tool === tool);
    const chooseTool = (value: string): void => {
        const next = TOOLS.find((entry) => entry.tool === value);
        if (next !== undefined) {
            onChooseTool(next.tool);
        }
    };

    return (
        <DropdownMenu>
            <Tooltip>
                <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                        <Button
                            type="button"
                            variant="bare"
                            size="bare"
                            className={cn(TOOL_SLOT_CLASS_NAME, 'shrink-0')}
                            style={{ width: TOOL_ROW_PART_WIDTH.toolMenuKey }}
                            aria-label={chosen ? `Tool: ${chosen.name}` : 'Tool'}
                            data-testid="toolbar-tool"
                            data-tool-control=""
                        >
                            {chosen?.icon}
                            <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
                        </Button>
                    </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>{chosen?.name}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" aria-label="Tool">
                <DropdownMenuRadioGroup value={tool} onValueChange={chooseTool} aria-label="Editing tools">
                    {TOOLS.map((entry) => (
                        <DropdownMenuRadioItem
                            key={entry.tool}
                            value={entry.tool}
                            className="gap-2"
                            data-testid={entry.testId}
                            data-tool-control=""
                        >
                            {entry.icon}
                            {entry.name}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
                {tool === 'chord' ? (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel>Chord type</DropdownMenuLabel>
                        <ChordTypeChoice chordType={chordType} onChordTypeChange={onChordTypeChange} />
                    </>
                ) : null}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export function PianoRollToolKeys({ folded, ...props }: PianoRollToolKeysProps & { folded: boolean }): ReactElement {
    const { tool, onChooseTool, chordType, onChordTypeChange } = props;
    const [focusedTool, setFocusedTool] = useState<PianoRollTool | null>(null);
    if (folded) {
        // Keys taken away report no blur, so what was focused among them is dropped here.
        if (focusedTool !== null) {
            setFocusedTool(null);
        }
        return <ToolMenuKey {...props} />;
    }
    return (
        <Row
            gap={0.5}
            shrink={false}
            role="radiogroup"
            aria-label="Editing tools"
            onBlur={(event) => {
                // Tab back into the group lands on the chosen tool.
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    setFocusedTool(null);
                }
            }}
        >
            {TOOLS.map((entry) => {
                const keyProps = {
                    entry,
                    chosen: entry.tool === tool,
                    onChoose: () => onChooseTool(entry.tool),
                    tabStop: entry.tool === (focusedTool ?? tool),
                    onFocus: () => setFocusedTool(entry.tool),
                };
                if (entry.tool === 'chord') {
                    return (
                        <ChordKey
                            key={entry.tool}
                            {...keyProps}
                            chordType={chordType}
                            onChordTypeChange={onChordTypeChange}
                        />
                    );
                }
                return <ToolKey key={entry.tool} {...keyProps} />;
            })}
        </Row>
    );
}
