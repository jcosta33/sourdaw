import { type ReactElement, type ReactNode } from 'react';

import { Brackets, ChartNoAxesColumnIncreasing, ChevronDown, Layers } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { setMetronomeVolume, toggleMetronome, toggleOverdub } from '#/modules/Transport/useCases';

type TransportSettingsProps = {
    overdubEnabled: boolean;
    showOverdub: boolean;
    metronomeEnabled: boolean;
    metronomeVolume: number;
    punchInEnabled: boolean;
    countInEnabled: boolean;
    countInBars: number;
    punchLocked: boolean;
    onTogglePunch: () => void;
    onToggleCountIn: () => void;
    onCycleCountInBars: () => void;
    children?: ReactNode;
};

type SettingsLatchProps = {
    active: boolean;
    label: string;
    icon?: ReactElement;
    disabled?: boolean;
    onClick: () => void;
};

const SettingsLatch = ({ active, label, icon, disabled, onClick }: SettingsLatchProps): ReactElement => (
    <LatchButton
        active={active}
        variant="lit"
        size="sm"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className="w-full justify-start"
    >
        {icon}
        {label}
    </LatchButton>
);

const MetronomeVolumeRow = ({ volume }: { volume: number }): ReactElement => (
    <Row className="gap-2 px-1 py-1">
        <span className="text-[11px] text-text-secondary">Volume</span>
        <Slider
            min={0}
            max={1}
            step={0.01}
            value={[volume]}
            onValueChange={(val) => setMetronomeVolume(val[0] ?? 0)}
            className="w-24 h-3"
            aria-label={`Metronome volume: ${Math.round(volume * 100)}%`}
        />
    </Row>
);

const TransportSettingsContent = ({
    overdubEnabled,
    showOverdub,
    metronomeEnabled,
    metronomeVolume,
    punchInEnabled,
    countInEnabled,
    countInBars,
    punchLocked,
    onTogglePunch,
    onToggleCountIn,
    onCycleCountInBars,
    children,
}: TransportSettingsProps): ReactElement => (
    <div className="space-y-2">
        <p className="px-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">
            Transport settings
        </p>
        {showOverdub ? (
            <SettingsLatch
                active={overdubEnabled}
                label="Overdub"
                icon={<Layers className="size-3.5" aria-hidden="true" />}
                onClick={toggleOverdub}
            />
        ) : null}
        <SettingsLatch active={metronomeEnabled} label="Metronome" onClick={toggleMetronome} />
        {metronomeEnabled ? <MetronomeVolumeRow volume={metronomeVolume} /> : null}
        <SettingsLatch
            active={punchInEnabled}
            label="Punch in/out"
            icon={<Brackets className="size-3.5" aria-hidden="true" />}
            disabled={punchLocked}
            onClick={onTogglePunch}
        />
        <SettingsLatch
            active={countInEnabled}
            label="Count-in"
            icon={<ChartNoAxesColumnIncreasing className="size-3.5" aria-hidden="true" />}
            onClick={onToggleCountIn}
        />
        {countInEnabled ? (
            <Button
                variant="ghost"
                size="sm"
                onClick={onCycleCountInBars}
                aria-label={`Count-in bars: ${countInBars}. Click to cycle.`}
                className="w-full justify-between"
            >
                Count-in bars <span>{countInBars}</span>
            </Button>
        ) : null}
        {children}
    </div>
);

export const TransportSettings = (props: TransportSettingsProps): ReactElement => (
    <Popover>
        <Tooltip>
            <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                    <Button
                        variant="default"
                        size="bare"
                        aria-label="Transport settings"
                        data-testid="transport-settings"
                        className="transport-bar__settings-key"
                    >
                        <ChevronDown className="size-3" aria-hidden="true" />
                    </Button>
                </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>Transport settings</TooltipContent>
        </Tooltip>
        <PopoverContent align="center" aria-label="Transport settings">
            <TransportSettingsContent {...props} />
        </PopoverContent>
    </Popover>
);
