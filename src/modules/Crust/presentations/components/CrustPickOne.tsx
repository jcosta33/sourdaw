import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

/** Why the keys are dimmed: a dead reason refuses a choice, a no-effect reason still takes one. */
type CrustPickOneReason =
    { deadReason?: string | null; noEffectReason?: never } | { deadReason?: never; noEffectReason: string | null };

const SET_VALUE_CLASS_NAME = 'daw-quiet-chosen text-(--quiet-label) forced-colors:text-[CanvasText]';
const REFUSED_CLASS_NAME =
    'text-label-unavailable hover:bg-transparent hover:text-label-unavailable forced-colors:text-[GrayText]';

/**
 * The quieter tone of a dimmed key. A key that only has no effect can still be chosen, so while it is not the
 * chosen one it keeps the live tone: the unavailable tone is too faint for a key that takes a press.
 */
function dimmedClassName({ isChosen, isDead }: { isChosen: boolean; isDead: boolean }): string | undefined {
    if (isChosen) {
        return SET_VALUE_CLASS_NAME;
    }
    return isDead ? REFUSED_CLASS_NAME : undefined;
}

/** One choice among a line of equal keys. Dimmed keys stay focusable and say why. */
export const CrustPickOne = <Value extends string | number>({
    name,
    options,
    chosen,
    onChoose,
    deadReason = null,
    noEffectReason = null,
}: {
    name: string;
    options: readonly { value: Value; label: string }[];
    chosen: Value;
    onChoose: (value: Value) => void;
} & CrustPickOneReason): ReactElement => {
    const isDead = deadReason !== null;
    const reason = deadReason ?? noEffectReason;

    return (
        // A flex row, so that the reason's wrapper takes the full width and not only what the keys need.
        <div className="flex w-full min-w-0 *:flex-1">
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <DawKeySlot size="panel" fullWidth role="group" aria-label={name}>
                        {options.map((option) => {
                            const isChosen = chosen === option.value;

                            return (
                                <Button
                                    key={option.value}
                                    type="button"
                                    variant="segment"
                                    size="panel-segment"
                                    className={cn(
                                        'px-0 aria-disabled:cursor-not-allowed',
                                        reason !== null && dimmedClassName({ isChosen, isDead })
                                    )}
                                    aria-pressed={isChosen}
                                    aria-disabled={isDead || undefined}
                                    aria-describedby={reasonId}
                                    onClick={() => {
                                        if (!isDead) {
                                            onChoose(option.value);
                                        }
                                    }}
                                >
                                    {option.label}
                                </Button>
                            );
                        })}
                    </DawKeySlot>
                )}
            </DeviceControlReason>
        </div>
    );
};
