import { type ReactElement } from 'react';

import { Brackets, ChartNoAxesColumnIncreasing, Repeat } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { toggleMetronome } from '#/modules/Transport/useCases';

type TransportToggleKeysProps = {
    isLooping: boolean;
    metronomeEnabled: boolean;
    punchInEnabled: boolean;
    countInEnabled: boolean;
    punchLocked: boolean;
    loopOnly: boolean;
    onToggleLoop: () => void;
    onTogglePunch: () => void;
    onToggleCountIn: () => void;
};

type ToggleKeyProps = {
    active: boolean;
    name: string;
    hint: string;
    testId: string;
    disabled?: boolean;
    onClick: () => void;
    children: ReactElement;
};

const ToggleKey = ({ active, name, hint, testId, disabled, onClick, children }: ToggleKeyProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <LatchButton
                active={active}
                variant="lit"
                size="transport-toggle"
                aria-label={name}
                aria-pressed={active}
                disabled={disabled}
                onClick={onClick}
                data-testid={testId}
            >
                {children}
            </LatchButton>
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
);

const MetronomeIcon = (): ReactElement => (
    <svg
        className="size-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M12 2L6 22h12L12 2z" />
        <path d="M12 12l4-8" />
    </svg>
);

export const TransportToggleKeys = ({
    isLooping,
    metronomeEnabled,
    punchInEnabled,
    countInEnabled,
    punchLocked,
    loopOnly,
    onToggleLoop,
    onTogglePunch,
    onToggleCountIn,
}: TransportToggleKeysProps): ReactElement => (
    <>
        <ToggleKey active={isLooping} name="Loop" hint="Loop (L)" testId="transport-loop" onClick={onToggleLoop}>
            <Repeat className="size-4" aria-hidden="true" />
        </ToggleKey>
        {loopOnly ? null : (
            <>
                <ToggleKey
                    active={metronomeEnabled}
                    name="Metronome"
                    hint="Metronome (M)"
                    testId="transport-metronome"
                    onClick={toggleMetronome}
                >
                    <MetronomeIcon />
                </ToggleKey>
                <ToggleKey
                    active={punchInEnabled}
                    name="Punch in/out"
                    hint="Punch In/Out (I)"
                    testId="transport-punch"
                    disabled={punchLocked}
                    onClick={onTogglePunch}
                >
                    <Brackets className="size-4" aria-hidden="true" />
                </ToggleKey>
                <ToggleKey
                    active={countInEnabled}
                    name="Count-in"
                    hint="Count-in"
                    testId="transport-countin"
                    onClick={onToggleCountIn}
                >
                    <ChartNoAxesColumnIncreasing className="size-4" aria-hidden="true" />
                </ToggleKey>
            </>
        )}
    </>
);
