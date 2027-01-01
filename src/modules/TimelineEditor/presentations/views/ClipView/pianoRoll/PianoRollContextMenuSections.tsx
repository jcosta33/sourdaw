import { type ReactElement } from 'react';

import { DawMenuButton, DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { type listApplicableGrooveTemplates } from '#/modules/MIDI/useCases';

import { type PianoRollContextMenuHandlers } from './pianoRollContextMenuActions';

const pillBtnClass = 'rounded bg-accent/50 px-1.5 py-0.5 text-[9px] hover:bg-accent';
const sectionLabelClass = 'font-normal normal-case tracking-normal';

type ClipboardSectionProps = {
    handlers: PianoRollContextMenuHandlers;
    selectedNoteIds: Set<string>;
    showDuplicate: boolean;
};

export function PianoRollContextMenuClipboardSection({
    handlers,
    selectedNoteIds,
    showDuplicate,
}: ClipboardSectionProps): ReactElement {
    return (
        <>
            {/* Select/Clipboard */}
            <DawMenuButton role="menuitem" shortcut="⌘A" onClick={handlers.selectAll}>
                Select All
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuButton role="menuitem" shortcut="⌘C" disabled={selectedNoteIds.size === 0} onClick={handlers.copy}>
                Copy
            </DawMenuButton>
            <DawMenuButton role="menuitem" shortcut="⌘X" disabled={selectedNoteIds.size === 0} onClick={handlers.cut}>
                Cut
            </DawMenuButton>
            <DawMenuButton role="menuitem" shortcut="⌘V" onClick={handlers.paste}>
                Paste
            </DawMenuButton>
            {showDuplicate && (
                <DawMenuButton role="menuitem" shortcut="⌘D" onClick={handlers.duplicate}>
                    Duplicate
                </DawMenuButton>
            )}
        </>
    );
}

type HandlersSectionProps = { handlers: PianoRollContextMenuHandlers };

const QUANTIZE_GRIDS = [1, 0.5, 0.25, 0.125] as const;
const QUANTIZE_LABELS: Record<(typeof QUANTIZE_GRIDS)[number], string> = {
    1: '1/4',
    0.5: '1/8',
    0.25: '1/16',
    0.125: '1/32',
};

export function PianoRollContextMenuQuantizeSection({ handlers }: HandlersSectionProps): ReactElement {
    return (
        <>
            {/* Quantize */}
            <DawMenuSeparator />
            {/* gridSize is beats while labels are note values in 4/4: the
                1-beat grid is the 1/4 note, matching the clip menu (#4801). */}
            <DawMenuSectionLabel className={sectionLabelClass}>Quantize</DawMenuSectionLabel>
            <Row align="stretch" gap={1} className="pl-[26px] pr-2 py-0.5">
                {QUANTIZE_GRIDS.map((gridSize) => (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        key={gridSize}
                        className={pillBtnClass}
                        onClick={() => handlers.quantize(gridSize)}
                    >
                        {QUANTIZE_LABELS[gridSize]}
                    </Button>
                ))}
            </Row>
            <DawMenuSectionLabel className={sectionLabelClass}>Quantize Length</DawMenuSectionLabel>
            <Row align="stretch" gap={1} className="pl-[26px] pr-2 py-0.5">
                {QUANTIZE_GRIDS.map((gridSize) => (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        key={`len-${gridSize}`}
                        className={pillBtnClass}
                        onClick={() => handlers.quantizeLength(gridSize)}
                    >
                        {QUANTIZE_LABELS[gridSize]}
                    </Button>
                ))}
            </Row>
        </>
    );
}

const TRANSPOSE_SEMITONES = [-12, -1, 1, 12] as const;
const TRANSPOSE_LABELS: Record<(typeof TRANSPOSE_SEMITONES)[number], string> = {
    '-12': '-Oct',
    '-1': '-1',
    1: '+1',
    12: '+Oct',
};

export function PianoRollContextMenuTransposeSection({ handlers }: HandlersSectionProps): ReactElement {
    return (
        <>
            {/* Transpose */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Transpose</DawMenuSectionLabel>
            <Row align="stretch" gap={1} className="pl-[26px] pr-2 py-0.5">
                {TRANSPOSE_SEMITONES.map((semitones) => (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        key={semitones}
                        className={pillBtnClass}
                        onClick={() => handlers.transpose(semitones)}
                    >
                        {TRANSPOSE_LABELS[semitones]}
                    </Button>
                ))}
            </Row>
        </>
    );
}

export function PianoRollContextMenuScaleSection({ handlers }: HandlersSectionProps): ReactElement {
    return (
        <>
            {/* Scale */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Scale</DawMenuSectionLabel>
            <DawMenuButton role="menuitem" onClick={handlers.snapToScale}>
                Snap to Scale
            </DawMenuButton>
        </>
    );
}

type DisabledSectionProps = {
    handlers: PianoRollContextMenuHandlers;
    disabled: boolean;
};

export function PianoRollContextMenuTransformSection({ handlers, disabled }: DisabledSectionProps): ReactElement {
    return (
        <>
            {/* Transform */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Transform</DawMenuSectionLabel>
            <DawMenuButton role="menuitem" disabled={disabled} onClick={handlers.invert}>
                Invert Pitch
            </DawMenuButton>
            <DawMenuButton role="menuitem" disabled={disabled} onClick={handlers.retrograde}>
                Reverse (Retrograde)
            </DawMenuButton>
        </>
    );
}

const VELOCITY_ACTIONS = [
    { key: '-20', label: '-20%', run: (handlers: PianoRollContextMenuHandlers) => handlers.scaleVelocity(0.8) },
    { key: '+20', label: '+20%', run: (handlers: PianoRollContextMenuHandlers) => handlers.scaleVelocity(1.2) },
    { key: '=100', label: '=100', run: (handlers: PianoRollContextMenuHandlers) => handlers.setVelocity(100) },
    { key: '=64', label: '=64', run: (handlers: PianoRollContextMenuHandlers) => handlers.setVelocity(64) },
] as const;

export function PianoRollContextMenuVelocitySection({ handlers, disabled }: DisabledSectionProps): ReactElement {
    return (
        <>
            {/* Velocity */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Velocity</DawMenuSectionLabel>
            <Row align="stretch" gap={1} className="pl-[26px] pr-2 py-0.5">
                {VELOCITY_ACTIONS.map((action) => (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        key={action.key}
                        disabled={disabled}
                        className={`${pillBtnClass} disabled:text-label-unavailable disabled:opacity-100 forced-colors:disabled:text-[GrayText]`}
                        onClick={() => action.run(handlers)}
                    >
                        {action.label}
                    </Button>
                ))}
            </Row>
        </>
    );
}

const HUMANIZE_ACTIONS = [
    { amount: 0.02, velocityAmount: 0.25, label: 'subtle' },
    { amount: 0.05, velocityAmount: 0.5, label: 'medium' },
] as const;

export function PianoRollContextMenuHumanizeSection({ handlers }: HandlersSectionProps): ReactElement {
    return (
        <>
            {/* Humanize */}
            <DawMenuSeparator />
            {HUMANIZE_ACTIONS.map(({ amount, velocityAmount, label }) => (
                <DawMenuButton
                    key={label}
                    role="menuitem"
                    onClick={() => handlers.humanize(amount, velocityAmount, label)}
                >
                    Humanize ({label})
                </DawMenuButton>
            ))}
        </>
    );
}

const STRUM_DIRECTIONS = ['up', 'down'] as const;

export function PianoRollContextMenuStrumSection({ handlers, disabled }: DisabledSectionProps): ReactElement {
    return (
        <>
            {/* Strum */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Strum</DawMenuSectionLabel>
            <Row align="stretch" gap={1} className="pl-[26px] pr-2 py-0.5">
                {STRUM_DIRECTIONS.map((direction) => (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        key={direction}
                        className={`${pillBtnClass} disabled:text-label-unavailable disabled:opacity-100 forced-colors:disabled:text-[GrayText]`}
                        disabled={disabled}
                        onClick={() => handlers.strum(direction)}
                    >
                        {direction === 'up' ? '↑ Up' : '↓ Down'}
                    </Button>
                ))}
            </Row>
        </>
    );
}

const APPLY_GROOVE_LABEL = 'Apply Groove (50%)';

type GrooveSectionProps = {
    handlers: PianoRollContextMenuHandlers;
    grooves: ReturnType<typeof listApplicableGrooveTemplates>;
    deleteDisabled: boolean;
};

export function PianoRollContextMenuGrooveSection({
    handlers,
    grooves,
    deleteDisabled,
}: GrooveSectionProps): ReactElement {
    return (
        <>
            {/* AI */}
            <DawMenuSeparator />
            <DawMenuButton
                role="menuitem"
                className="font-medium text-[var(--color-accent-lavender)] focus-visible:text-[var(--color-accent-lavender)]"
                onClick={handlers.aiComplete}
            >
                AI Auto-Complete
            </DawMenuButton>
            {/* Groove */}
            <DawMenuSeparator />
            <DawMenuSectionLabel className={sectionLabelClass}>Groove</DawMenuSectionLabel>
            <DawMenuButton role="menuitem" onClick={handlers.extractGroove}>
                Extract Groove
            </DawMenuButton>
            {/* w-0 min-w-full keeps a long groove name from widening the menu, so it truncates instead. */}
            <div role="group" aria-label={APPLY_GROOVE_LABEL} className="w-0 min-w-full">
                <DawMenuSectionLabel className={sectionLabelClass}>{APPLY_GROOVE_LABEL}</DawMenuSectionLabel>
                {grooves.map((groove) => (
                    <DawMenuButton
                        key={groove.id}
                        role="menuitem"
                        title={groove.name}
                        onClick={() => handlers.applyGroove(groove.id)}
                    >
                        {groove.name}
                    </DawMenuButton>
                ))}
            </div>
            {/* Delete */}
            <DawMenuSeparator />
            <DawMenuButton
                role="menuitem"
                tone="danger"
                shortcut="⌫"
                disabled={deleteDisabled}
                onClick={handlers.deleteSelected}
            >
                Delete Selected
            </DawMenuButton>
        </>
    );
}
