import { type ReactElement } from 'react';

import { RadioGroup } from 'radix-ui';

import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { ThemePicture } from './ThemePicture';

import type { Preferences } from '../../models/Preferences';

type Theme = Preferences['theme'];

const THEMES: readonly { value: Theme; label: string }[] = [
    { value: 'system', label: 'System' },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
];

const IDLE_CLASS_NAME = cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME, 'cursor-pointer');

/** The three themes side by side, each drawn: a radio group with one tab stop, where the arrows move and choose. */
export const ThemeChoice = ({ value, onChange }: { value: Theme; onChange: (theme: Theme) => void }): ReactElement => (
    <RadioGroup.Root
        aria-label="Theme"
        value={value}
        onValueChange={(next) => {
            const chosen = THEMES.find((theme) => theme.value === next);
            if (chosen) {
                onChange(chosen.value);
            }
        }}
        className={cn('grid grid-cols-3 gap-px', KEY_GROUP_LINE_CLASS_NAME)}
    >
        {THEMES.map((theme) => (
            <RadioGroup.Item
                key={theme.value}
                value={theme.value}
                className={cn(
                    'flex min-w-0 flex-col gap-[9px] p-2.5 pb-2 text-left outline-none @max-[640px]:p-1.5',
                    'focus-visible:outline-solid',
                    FOCUS_ROW_CLASS_NAME,
                    theme.value === value ? PICK_ONE_ROW_CLASS_NAMES.selected : IDLE_CLASS_NAME
                )}
            >
                <ThemePicture theme={theme.value} />
                <span className="text-[13px] leading-[18px]">{theme.label}</span>
            </RadioGroup.Item>
        ))}
    </RadioGroup.Root>
);
