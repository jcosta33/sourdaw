import { type KeyboardEvent, type ReactElement, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { DialogTitle } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';

import { type PreferencesSection } from '../../events/PreferencesEvents';
import { SHORTCUT_PREFERENCES_LABELS } from '../../useCases/shortcutPreferencesLabels';

import { ResetDefaultsQuestion } from './ResetDefaultsQuestion';

// Button's own classes hide the outline, so the row's has to be turned back on.
const ROW_CLASS_NAME = `flex h-7 w-full shrink-0 justify-start rounded-sm px-2 text-left text-[13px] ${FOCUS_ROW_CLASS_NAME} focus-visible:ring-0 focus-visible:outline-solid`;

const IDLE_ROW_CLASS_NAME = cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME);

function moveInIndex(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    const rows = Array.from(event.currentTarget.parentElement?.querySelectorAll('button') ?? []);
    const from = rows.indexOf(event.currentTarget);
    const destinations: Record<string, number> = {
        ArrowUp: Math.max(from - 1, 0),
        ArrowDown: Math.min(from + 1, rows.length - 1),
        Home: 0,
        End: rows.length - 1,
    };
    const destination = destinations[event.key];
    if (destination === undefined) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    rows[destination]?.focus();
}

type PreferencesIndexProps = {
    items: readonly { id: PreferencesSection; label: string }[];
    current: PreferencesSection;
    onSelect: (section: PreferencesSection) => void;
};

const SectionRows = ({ items, current, onSelect }: PreferencesIndexProps): ReactElement => (
    <Stack as="nav" aria-label="Preferences sections" gap={0.5} shrink={false} className="@max-[640px]:hidden">
        {items.map((item) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={item.id}
                aria-current={current === item.id ? 'page' : undefined}
                className={cn(
                    ROW_CLASS_NAME,
                    current === item.id ? PICK_ONE_ROW_CLASS_NAMES.selected : IDLE_ROW_CLASS_NAME
                )}
                onClick={() => onSelect(item.id)}
                onKeyDown={moveInIndex}
            >
                {item.label}
            </Button>
        ))}
    </Stack>
);

/** Stands in for the rows where the dialog is too narrow for them. */
const SectionSelect = ({ items, current, onSelect }: PreferencesIndexProps): ReactElement => (
    <DawCompactSelect
        size="sidebar"
        aria-label="Preferences section"
        className="hidden max-w-[200px] min-w-0 flex-1 @max-[640px]:block"
        value={current}
        onChange={(event) => {
            const chosen = items.find((item) => item.id === event.target.value);
            if (chosen) {
                onSelect(chosen.id);
            }
        }}
    >
        {items.map((item) => (
            <option key={item.id} value={item.id}>
                {item.label}
            </option>
        ))}
    </DawCompactSelect>
);

/** The dialog's index of pages, with Reset Defaults under it. In a narrow dialog it lies across the top. */
export const PreferencesIndex = ({ items, current, onSelect }: PreferencesIndexProps): ReactElement => {
    const [askingToReset, setAskingToReset] = useState(false);

    return (
        <Stack
            shrink={false}
            className="w-[176px] overflow-y-auto border-r border-shadow-edge px-3 pt-[19px] pb-4 @max-[640px]:h-[62px] @max-[640px]:w-auto @max-[640px]:flex-row @max-[640px]:items-center @max-[640px]:gap-2 @max-[640px]:border-r-0 @max-[640px]:pr-[50px] @max-[640px]:pb-[17px] @max-[640px]:pl-4"
        >
            <DialogTitle className="mb-[17px] h-[26px] shrink-0 px-2 text-left text-sm leading-[26px] text-text-secondary @max-[640px]:sr-only">
                {SHORTCUT_PREFERENCES_LABELS.dialog}
            </DialogTitle>

            <SectionRows items={items} current={current} onSelect={onSelect} />
            <SectionSelect items={items} current={current} onSelect={onSelect} />

            <p className="mt-auto shrink-0 px-2 pt-3 pb-1.5 text-caption leading-[15px] text-text-tertiary @max-[640px]:hidden">
                Changes apply at once.
            </p>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(ROW_CLASS_NAME, IDLE_ROW_CLASS_NAME, '@max-[640px]:ml-auto @max-[640px]:w-auto')}
                onClick={() => setAskingToReset(true)}
            >
                Reset Defaults
            </Button>

            <ResetDefaultsQuestion open={askingToReset} onClose={() => setAskingToReset(false)} />
        </Stack>
    );
};
