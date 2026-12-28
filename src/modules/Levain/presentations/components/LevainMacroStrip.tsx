/**
 * LevainMacroStrip — 8 musical macro knobs using RotaryKnob.
 * Horizontal in wide contexts, grid in narrow (sidebar).
 */
import { type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Stack } from '#/components/layout';

type LevainMacroStripProps = {
    macros: readonly number[];
    labels: readonly string[];
    onMacroChange: (index: number, value: number) => void;
    spaceAvailable?: boolean;
    compact?: boolean;
};

export const LevainMacroStrip = ({
    macros,
    labels,
    onMacroChange,
    spaceAvailable = true,
    compact,
}: LevainMacroStripProps): ReactElement => (
    <Stack className="shrink-0">
        <Grid cols={4} gap={1} className="@[28rem]/levain:grid-cols-8">
            {labels.map((label, i) => {
                const spaceUnavailable = label === 'Space' && !spaceAvailable;
                return (
                    <div key={label} className="flex min-w-0 flex-col items-center gap-1 text-center">
                        <RotaryKnob
                            value={macros[i] ?? 0.5}
                            onChange={(v) => onMacroChange(i, v)}
                            min={0}
                            max={1}
                            step={0.01}
                            defaultValue={0.5}
                            size={compact ? 'sm' : 'md'}
                            label={label}
                            className="min-w-0 max-w-full [&>span]:-my-px [&>span]:leading-[11px] [&>span]:tracking-tight [&>span]:wrap-anywhere [&>span]:whitespace-normal"
                            tone="amber"
                            disabled={spaceUnavailable}
                            title={spaceUnavailable ? 'Space requires a loaded Room microphone position.' : undefined}
                        />
                        {spaceUnavailable ? (
                            <span className="text-caption text-text-secondary">Requires a Room mic</span>
                        ) : null}
                    </div>
                );
            })}
        </Grid>
    </Stack>
);
