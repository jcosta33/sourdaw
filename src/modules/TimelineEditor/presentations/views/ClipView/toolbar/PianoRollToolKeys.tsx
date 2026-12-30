import { type KeyboardEvent, type ReactElement, type Ref, useRef, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { CHORD_TYPE_KEYS } from '#/modules/MIDI/useCases';

import { TOOL_ROW_PART_WIDTH } from '../../../helpers/fitPianoRollToolbar';
import { type PianoRollChordType } from '../../../hooks/pianoRollInteractions/interactionModel';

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

type ToolKeyProps = {
    entry: ToolEntry;
    chosen: boolean;
    onChoose: () => void;
    /** The chord type the chosen Chord key shows, and the list it opens. */
    chordList?: { chordType: PianoRollChordType; open: boolean; onOpen: () => void };
    ref?: Ref<HTMLButtonElement>;
};

function ToolKey({ entry, chosen, onChoose, chordList, ref }: ToolKeyProps): ReactElement {
    const press = chordList?.onOpen ?? onChoose;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    ref={ref}
                    type="button"
                    variant="ghost"
                    size={chordList ? 'sm' : 'icon-sm'}
                    lamp={false}
                    style={chordList ? { width: TOOL_ROW_PART_WIDTH.chordKey } : undefined}
                    role="radio"
                    aria-checked={chosen}
                    aria-haspopup={chordList ? 'menu' : undefined}
                    aria-expanded={chordList?.open}
                    aria-label={chordList ? `${entry.name}, ${chordList.chordType}` : entry.name}
                    tabIndex={chosen ? 0 : -1}
                    data-testid={entry.testId}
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
            <TooltipContent>{entry.name}</TooltipContent>
        </Tooltip>
    );
}

type ChordKeyProps = {
    entry: ToolEntry;
    chosen: boolean;
    onChoose: () => void;
    chordType: PianoRollChordType;
    onChordTypeChange: (chordType: PianoRollChordType) => void;
};

function ChordKey({ entry, chosen, onChoose, chordType, onChordTypeChange }: ChordKeyProps): ReactElement {
    const [open, setOpen] = useState(false);
    const keyRef = useRef<HTMLButtonElement>(null);

    const chooseType = (value: string): void => {
        const next = CHORD_TYPE_KEYS.find((candidate) => candidate === value);
        if (next !== undefined) {
            onChordTypeChange(next);
        }
    };

    return (
        <span className="relative">
            <ToolKey
                ref={keyRef}
                entry={entry}
                chosen={chosen}
                onChoose={onChoose}
                chordList={chosen ? { chordType, open, onOpen: () => setOpen(true) } : undefined}
            />
            <DropdownMenu open={open} onOpenChange={setOpen}>
                {/* Only places the list: the key itself opens it, and only once Chord is chosen. */}
                <DropdownMenuTrigger asChild>
                    <span aria-hidden="true" className="pointer-events-none absolute inset-0" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    align="start"
                    aria-label="Chord type"
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        keyRef.current?.focus();
                    }}
                >
                    <DropdownMenuRadioGroup
                        value={chordType}
                        onValueChange={chooseType}
                        data-testid="toolbar-chord-type"
                    >
                        {CHORD_TYPE_KEYS.map((type) => (
                            <DropdownMenuRadioItem key={type} value={type}>
                                {type}
                            </DropdownMenuRadioItem>
                        ))}
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

type PianoRollToolKeysProps = {
    tool: PianoRollTool;
    onChooseTool: (tool: PianoRollTool) => void;
    chordType: PianoRollChordType;
    onChordTypeChange: (chordType: PianoRollChordType) => void;
};

export function PianoRollToolKeys({
    tool,
    onChooseTool,
    chordType,
    onChordTypeChange,
}: PianoRollToolKeysProps): ReactElement {
    return (
        <Row gap={0.5} shrink={false} role="radiogroup" aria-label="Editing tools">
            {TOOLS.map((entry) => {
                const keyProps = {
                    entry,
                    chosen: entry.tool === tool,
                    onChoose: () => onChooseTool(entry.tool),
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
