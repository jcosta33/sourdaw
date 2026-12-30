import { useState, type ReactElement } from 'react';

import { Plus } from 'lucide-react';

import { BipolarSlider } from '#/components/ui/bipolar-slider';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { Slider } from '#/components/ui/slider';
import { Switch } from '#/components/ui/switch';
import { tokenSource } from '#/styles/tokenSource';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';

import { DevicePanelGallery } from './ControlGalleryDevicePanel';
import { GallerySection } from './ControlGallerySection';
import { DawCompactCheckbox } from './DawCompactCheckbox';
import { DawDisplaySurface } from './DawDisplaySurface';
import { DawKeySlot } from './DawKeySlot';
import { DawMeterBar } from './DawMeterBar';
import { DawPluginChip } from './DawPluginChip';
import { DawPluginLed } from './DawPluginLed';
import { DawPluginToggle } from './DawPluginToggle';
import { DawSwatchRow } from './DawSwatchRow';
import { DawTransportCluster } from './DawTransportCluster';
import { DesignTokenGallery } from './DesignTokenGallery';
import { DevicePresetSlot } from './DevicePresetSlot';
import { Fader } from './Fader';
import { LatchButton } from './LatchButton';
import { LED } from './LED';
import { MechanicalSwitch } from './MechanicalSwitch';
import { MixerStripValue } from './MixerStripValue';
import { RotaryKnob } from './RotaryKnob';
import { ValueField } from './ValueField';

const KNOB_TONES = [
    'neutral',
    'amber',
    'cyan',
    'peach',
    'lavender',
    'mint',
    'steel',
    'danger',
    'rose',
    'indigo',
    'sage',
    'copper',
] as const;
// The readout lamps have no steel tone.
const LED_TONES = [
    'neutral',
    'amber',
    'cyan',
    'peach',
    'lavender',
    'mint',
    'danger',
    'rose',
    'indigo',
    'sage',
    'copper',
] as const;
const KNOB_SIZES = ['sm', 'md', 'lg', 'xl', 'panel-xs', 'panel-sm', 'panel', 'panel-lg'] as const;
// Only the knob takes the device colours, so they stay out of the tones the chips share.
const DEVICE_KNOB_TONES = ['gluten', 'fermenter', 'toaster'] as const;
const PRESET_NAMES = ['Drum Bus', 'Vocal Glue', 'A preset with a name far too long for the slot'] as const;
const BUTTON_VARIANTS = ['default', 'primary', 'ghost', 'destructive', 'ghost-danger', 'link'] as const;
const BUTTON_SIZES = ['xs', 'sm', 'bar', 'default', 'panel-sm', 'panel'] as const;
const SLOT_CHOICES = ['Left', 'Centre', 'Right'] as const;
const SWATCHES = [
    { value: 'var(--color-text-primary)', label: 'Text colour' },
    { value: 'var(--color-bg-app)', label: 'App colour' },
    { value: 'var(--color-accent-amber)', label: 'Amber' },
    { value: 'var(--color-accent-indigo)', label: 'Indigo' },
] as const;
const ICON_SIZES = [
    'icon-xs',
    'icon-sm',
    'icon-transport',
    'icon-wide',
    'icon',
    'icon-panel-sm',
    'icon-panel',
] as const;
const LATCH_SIZES = [
    { size: 'xs', label: 'XS' },
    { size: 'sm', label: 'SM' },
    { size: 'md', label: 'MD' },
    { size: 'lg', label: 'LG' },
    { size: 'icon', label: 'IC' },
    { size: 'icon-sm', label: 'S' },
] as const;
/** The drawn keys of the transport bar, shown at their sizes before the bar uses them. */
const TRANSPORT_LATCHES = [
    { size: 'transport', label: 'Rec' },
    { size: 'transport-play', label: 'Play' },
    { size: 'transport-toggle', label: 'Loop' },
] as const;
const LATCH_ROWS = [
    { row: 'Latch sizes', sizes: LATCH_SIZES },
    { row: 'Transport latches', sizes: TRANSPORT_LATCHES },
];
const LATCH_VARIANTS = ['lit', 'solo', 'mute', 'record', 'play', 'primary'] as const;
const LIT_LATCHES = [
    { variant: 'solo', label: 'S', name: 'Latched solo' },
    { variant: 'mute', label: 'M', name: 'Latched mute' },
    { variant: 'record', label: 'R', name: 'Latched record' },
    { variant: 'play', label: 'O', name: 'Latched monitor' },
] as const;
const CHIP_SHAPES = ['pill', 'soft'] as const;

function KnobGallery(): ReactElement {
    const [knobValue, setKnobValue] = useState(0.62);
    return (
        <GallerySection title="Knob">
            <div className="flex items-end gap-6">
                <div className="flex flex-col items-center gap-2">
                    <RotaryKnob value={knobValue} onChange={setKnobValue} min={0} max={1} step={0.01} label="Width" />
                    <output aria-label="Knob value">{Math.round(knobValue * 100)}%</output>
                </div>
                <RotaryKnob value={0.35} onChange={() => {}} min={0} max={1} label="Learning" isLearning />
                <RotaryKnob value={0.8} onChange={() => {}} min={0} max={1} label="Mapped" isMapped />
                <RotaryKnob
                    value={0.5}
                    onChange={() => {}}
                    min={0}
                    max={1}
                    label="Modulated"
                    modulations={[{ id: 'gallery-lfo', amount: 0.25, color: 'var(--color-accent-lavender)' }]}
                />
                <RotaryKnob value={-0.4} onChange={() => {}} min={-1} max={1} label="Bipolar" bipolar />
                <RotaryKnob value={0.6} onChange={() => {}} min={0} max={1} label="Disabled" disabled />
            </div>
            <div className="flex flex-wrap items-end gap-4">
                {KNOB_SIZES.map((size) => (
                    <RotaryKnob key={size} value={0.6} onChange={() => {}} min={0} max={1} label={size} size={size} />
                ))}
            </div>
            <div className="flex flex-wrap items-end gap-4">
                {[...KNOB_TONES, ...DEVICE_KNOB_TONES].map((tone) => (
                    <RotaryKnob key={tone} value={0.7} onChange={() => {}} min={0} max={1} label={tone} tone={tone} />
                ))}
            </div>
        </GallerySection>
    );
}

function PresetSlotGallery(): ReactElement {
    const [index, setIndex] = useState(0);
    const step = (direction: number): void =>
        setIndex((current) => (current + direction + PRESET_NAMES.length) % PRESET_NAMES.length);
    return (
        <GallerySection title="Preset slot">
            <DevicePresetSlot
                name={PRESET_NAMES[index] ?? PRESET_NAMES[0]}
                onPrevious={() => step(-1)}
                onNext={() => step(1)}
                previousLabel="Previous gallery preset"
                nextLabel="Next gallery preset"
            />
            <DevicePresetSlot
                name="Unavailable"
                onPrevious={() => {}}
                onNext={() => {}}
                previousLabel="Previous unavailable preset"
                nextLabel="Next unavailable preset"
                disabled
            />
            <DevicePresetSlot
                name="Locked"
                onPrevious={() => {}}
                onNext={() => {}}
                previousLabel="Previous locked preset"
                nextLabel="Next locked preset"
                stepDisabledReason="Presets are locked while the device is matching."
            />
            {['Pattern A1', 'Breakbeat with ghost notes'].map((name) => (
                <DevicePresetSlot
                    key={name}
                    width="compact"
                    name={name}
                    onPrevious={() => {}}
                    onNext={() => {}}
                    previousLabel={`Previous before ${name}`}
                    nextLabel={`Next after ${name}`}
                />
            ))}
        </GallerySection>
    );
}

function FaderGallery(): ReactElement {
    const [gain, setGain] = useState(1);
    return (
        <GallerySection title="Fader">
            <div className="flex items-end gap-6">
                <div className="flex flex-col items-center gap-2 px-8 pt-6">
                    <Fader
                        value={gain}
                        onChange={setGain}
                        min={0}
                        max={FADER_MAX_GAIN}
                        valueScale="gain"
                        unityValue={1}
                        step={0.01}
                        fineStep={0.001}
                        height={180}
                        showScale
                        aria-label="Gallery gain fader"
                    />
                    <output aria-label="Fader value">{formatGainDb(gain)} dB</output>
                </div>
                <div className="flex flex-col items-start gap-3 text-xs text-text-secondary">
                    <span>
                        Silence: <code>0</code>
                    </span>
                    <span>
                        Unity: <code>1.0</code> at 70% throw
                    </span>
                    <span>
                        Headroom: <code>{FADER_MAX_GAIN.toFixed(3)}</code>
                    </span>
                </div>
            </div>
        </GallerySection>
    );
}

function ToggleGallery(): ReactElement {
    const [enabled, setEnabled] = useState(true);
    return (
        <GallerySection title="Toggle">
            <div className="flex items-center gap-3">
                <DawPluginToggle
                    pressed={enabled}
                    tone="amber"
                    aria-label="Gallery bypass"
                    onClick={() => setEnabled((current) => !current)}
                />
                <span aria-live="polite">{enabled ? 'Enabled' : 'Bypassed'}</span>
            </div>
        </GallerySection>
    );
}

const CHOICE_BOX_STATES = [
    { state: 'Unchecked', checked: false, disabled: false },
    { state: 'Checked', checked: true, disabled: false },
    { state: 'Disabled', checked: false, disabled: true },
    { state: 'Disabled checked', checked: true, disabled: true },
] as const;

function markMixed(node: HTMLInputElement | null): void {
    if (node) {
        node.indeterminate = true;
    }
}

function ChoiceBoxGallery(): ReactElement {
    return (
        <GallerySection title="Checkbox and radio">
            {(['checkbox', 'radio'] as const).map((type) => (
                <div key={type} className="flex flex-wrap items-center gap-4 text-[11px] text-text-secondary">
                    {CHOICE_BOX_STATES.map(({ state, checked, disabled }) => (
                        <label key={state} className="flex items-center gap-1.5">
                            <DawCompactCheckbox
                                type={type}
                                name={disabled ? undefined : `gallery-${type}`}
                                defaultChecked={checked}
                                disabled={disabled}
                            />
                            {`${state} ${type}`}
                        </label>
                    ))}
                    {type === 'checkbox' ? (
                        <label className="flex items-center gap-1.5" htmlFor="gallery-mixed-checkbox">
                            <DawCompactCheckbox id="gallery-mixed-checkbox" ref={markMixed} />
                            Mixed checkbox
                        </label>
                    ) : null}
                </div>
            ))}
        </GallerySection>
    );
}

function ButtonGallery(): ReactElement {
    return (
        <GallerySection title="Button">
            {BUTTON_VARIANTS.map((variant) => (
                <div key={variant} className="flex items-center gap-2">
                    <Button variant={variant}>{variant}</Button>
                    <Button variant={variant} aria-pressed>
                        {variant} on
                    </Button>
                    <Button variant={variant} disabled>
                        {variant} disabled
                    </Button>
                </div>
            ))}
            <div className="flex items-center gap-2">
                {BUTTON_SIZES.map((size) => (
                    <Button key={size} size={size}>
                        size {size}
                    </Button>
                ))}
                {ICON_SIZES.map((size) => (
                    <Button key={size} size={size} aria-label={`size ${size}`} title={`size ${size}`}>
                        <Plus />
                    </Button>
                ))}
            </div>
            <div role="group" aria-label="Bar keys" className="flex items-center gap-2">
                <Button size="bar" aria-pressed={false}>
                    bar off
                </Button>
                <Button size="bar" aria-pressed>
                    bar on
                </Button>
            </div>
            <p className="text-[11px] text-text-secondary">
                A downloaded model stays in storage until you{' '}
                <Button variant="link" size="inline">
                    remove it
                </Button>
                .
            </p>
        </GallerySection>
    );
}

function KeySlotGallery(): ReactElement {
    const [choice, setChoice] = useState<string>('Left');
    return (
        <GallerySection title="Key slot">
            {[false, true].map((fullWidth) => (
                <DawKeySlot
                    key={String(fullWidth)}
                    fullWidth={fullWidth}
                    role="group"
                    aria-label={fullWidth ? 'Full width slot' : 'Fitted slot'}
                >
                    {SLOT_CHOICES.map((label) => (
                        <Button
                            key={label}
                            variant="segment"
                            size="sm"
                            aria-pressed={choice === label}
                            disabled={label === 'Right'}
                            onClick={() => setChoice(label)}
                        >
                            {label}
                        </Button>
                    ))}
                </DawKeySlot>
            ))}
        </GallerySection>
    );
}

function RowGallery(): ReactElement {
    return (
        <GallerySection title="Row">
            <div className="flex w-64 flex-col gap-1">
                <Button variant="row">Row at rest</Button>
                <Button variant="row" aria-current="true">
                    Row selected
                </Button>
                <Button variant="row">
                    <span className="flex flex-col">
                        <span>Two-line row</span>
                        <span className="text-[11px] text-text-secondary">A second line of detail</span>
                    </span>
                </Button>
                <Button variant="row" disabled>
                    Row disabled
                </Button>
            </div>
        </GallerySection>
    );
}

function InlineInputGallery(): ReactElement {
    return (
        <GallerySection title="Inline input">
            <Input variant="inline" aria-label="Gallery inline input" defaultValue="Rename me" />
            <Input variant="inline" aria-label="Gallery invalid inline input" defaultValue="Invalid" aria-invalid />
            <Input variant="inline" aria-label="Gallery disabled inline input" defaultValue="Disabled" disabled />
        </GallerySection>
    );
}

function SwatchGallery(): ReactElement {
    const [lightChoice, setLightChoice] = useState('var(--color-text-primary)');
    const [darkChoice, setDarkChoice] = useState('var(--color-bg-app)');
    return (
        <GallerySection title="Swatch row">
            <DawSwatchRow colors={SWATCHES} value={lightChoice} onChange={setLightChoice} />
            <DawSwatchRow colors={SWATCHES} value={darkChoice} onChange={setDarkChoice} />
        </GallerySection>
    );
}

function LatchGallery(): ReactElement {
    return (
        <GallerySection title="Latch button">
            {/* The four meanings lit side by side, with the labels the app gives them, to compare their colours. */}
            <div role="group" aria-label="Lit latches" className="flex items-center gap-2">
                {LIT_LATCHES.map(({ variant, label, name }) => (
                    <LatchButton key={variant} variant={variant} size="icon-sm" active aria-pressed aria-label={name}>
                        {label}
                    </LatchButton>
                ))}
            </div>
            {LATCH_ROWS.map(({ row, sizes }) => (
                <div key={row} role="group" aria-label={row} className="flex items-center gap-2">
                    {sizes.map(({ size, label }) => (
                        <LatchButton key={size} size={size} title={`size ${size}`}>
                            {label}
                        </LatchButton>
                    ))}
                </div>
            ))}
            {LATCH_VARIANTS.map((variant) => (
                <div key={variant} className="flex items-center gap-2">
                    <LatchButton variant={variant}>{variant}</LatchButton>
                    <LatchButton variant={variant} active aria-pressed>
                        {variant} on
                    </LatchButton>
                    <LatchButton variant={variant} disabled>
                        {variant} disabled
                    </LatchButton>
                </div>
            ))}
        </GallerySection>
    );
}

function ChipGallery(): ReactElement {
    return (
        <GallerySection title="Chip">
            {CHIP_SHAPES.map((shape) => (
                <div key={shape} className="flex flex-wrap items-center gap-2">
                    {KNOB_TONES.map((tone) => (
                        <DawPluginChip key={tone} shape={shape} tone={tone} active>
                            {tone}
                        </DawPluginChip>
                    ))}
                </div>
            ))}
            <div className="flex items-center gap-2">
                <DawPluginChip active={false}>rest</DawPluginChip>
                <DawPluginChip disabled>unavailable</DawPluginChip>
                <DawPluginChip aria-disabled title="Inert in this mode.">
                    inert
                </DawPluginChip>
                <DawPluginToggle pressed={false} offLabel="Bypass off" />
                <DawPluginToggle pressed tone="amber" onLabel="Bypass on" />
            </div>
        </GallerySection>
    );
}

function SwitchGallery(): ReactElement {
    const [checked, setChecked] = useState(true);
    return (
        <GallerySection title="Switch">
            <Switch checked={checked} onCheckedChange={setChecked} aria-label="Gallery switch" />
            <Switch checked={false} onCheckedChange={() => {}} aria-label="Gallery switch off" />
            <Switch checked onCheckedChange={() => {}} aria-label="Gallery switch on" />
            <Switch checked onCheckedChange={() => {}} aria-label="Gallery switch disabled" disabled />
            <Switch checked={false} onCheckedChange={() => {}} aria-label="Gallery switch off disabled" disabled />
            <MechanicalSwitch checked={checked} onChange={setChecked} size="sm" label="Small" />
            <MechanicalSwitch checked={false} onChange={() => {}} label="Medium" />
            <MechanicalSwitch checked onChange={() => {}} size="lg" label="Large" />
        </GallerySection>
    );
}

function SliderGallery(): ReactElement {
    const [level, setLevel] = useState([40]);
    const [pan, setPan] = useState(0);
    const [send, setSend] = useState([70]);
    const [offSend, setOffSend] = useState([55]);
    return (
        <GallerySection title="Slider">
            <Slider className="w-48" value={level} onValueChange={setLevel} aria-label="Gallery level slider" />
            <Slider className="w-48" value={[60]} disabled aria-label="Gallery disabled slider" />
            <Slider orientation="vertical" value={[70]} aria-label="Gallery vertical slider" />
            <div className="w-48">
                <BipolarSlider value={pan} onValueChange={setPan} min={-1} max={1} label="Pan" />
            </div>
            <Slider look="bar" className="w-48" value={send} onValueChange={setSend} aria-label="Gallery level bar" />
            <Slider
                look="bar"
                off
                className="w-48"
                value={offSend}
                onValueChange={setOffSend}
                aria-label="Gallery off bar"
            />
            <Slider look="bar" className="w-48" value={[60]} disabled aria-label="Gallery disabled bar" />
        </GallerySection>
    );
}

function ReadoutGallery(): ReactElement {
    const [value, setValue] = useState(12);
    return (
        <GallerySection title="Readout">
            <ValueField value={value} onChange={setValue} unit=" ms" label="Delay" />
            <ValueField value={3} onChange={() => {}} readOnly ariaLabel="Gallery read-only value" />
            <MixerStripValue>-6.0 dB</MixerStripValue>
            <MixerStripValue size="sm">-12.0</MixerStripValue>
            {LED_TONES.map((tone) => (
                <DawPluginLed key={tone} tone={tone}>
                    {tone}
                </DawPluginLed>
            ))}
            <DawTransportCluster tone="strip">
                <Button variant="default" size="sm">
                    Strip cluster
                </Button>
            </DawTransportCluster>
            <DawTransportCluster tone="well">
                <Button variant="default" size="sm">
                    Well cluster
                </Button>
            </DawTransportCluster>
        </GallerySection>
    );
}

function LedGallery(): ReactElement {
    return (
        <GallerySection title="LED">
            <div className="flex items-center gap-2">
                <LED on={false} variant="cyan" />
                <span>Idle</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on variant="mint" />
                <span>Signal</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on variant="red" />
                <span>Clipping</span>
            </div>
            <LED on variant="amber" size="sm" />
            <LED on variant="cyan" size="lg" />
            <LED on={false} variant="mint" />
            <LED on={false} variant="amber" />
            <LED on={false} variant="red" />
            <div className="flex items-center gap-2">
                <LED on variant="mint" size="xs" />
                <span>Row lamp on</span>
            </div>
            <div className="flex items-center gap-2">
                <LED on={false} variant="mint" size="xs" />
                <span>Row lamp off</span>
            </div>
        </GallerySection>
    );
}

function MeterGallery(): ReactElement {
    const [meter, setMeter] = useState(68);
    return (
        <GallerySection title="Meter">
            <div className="flex w-full max-w-md flex-col gap-3">
                <div
                    role="meter"
                    aria-label="Gallery level meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={meter}
                >
                    <DawMeterBar value={meter} />
                </div>
                <DawMeterBar value={meter} size="sm" />
                <DawMeterBar value={meter} fillClassName="bg-lit" />
                <div className="flex gap-2">
                    {[22, 68, 100].map((level) => (
                        <button
                            key={level}
                            type="button"
                            className="rounded border border-border px-2 py-1 text-xs"
                            aria-pressed={meter === level}
                            onClick={() => setMeter(level)}
                        >
                            {level === 100 ? 'Peak' : `${level}%`}
                        </button>
                    ))}
                </div>
            </div>
        </GallerySection>
    );
}

function DisplayGallery(): ReactElement {
    return (
        <GallerySection title="Display">
            <DawDisplaySurface className="min-w-56 justify-start font-mono text-sm">−12.4 dBFS</DawDisplaySurface>
            <DawDisplaySurface accentTop className="min-w-56 justify-start font-mono text-sm text-state-record">
                RECORDING · 00:42
            </DawDisplaySurface>
        </GallerySection>
    );
}

export function ControlGallery({ tokenCss = tokenSource }: { tokenCss?: string }): ReactElement {
    return (
        <main className="min-h-screen bg-bg-app p-6 text-text-primary">
            <div className="mx-auto flex max-w-6xl flex-col gap-6">
                <header>
                    <p className="text-xs uppercase tracking-widest text-text-muted">Development only</p>
                    <h1 className="mt-1 text-2xl font-semibold">Sourdaw control gallery</h1>
                    <p className="mt-2 max-w-3xl text-sm text-text-secondary">
                        Shared controls rendered in supported states. Interactions use local demo state and do not
                        change a project.
                    </p>
                </header>
                <KnobGallery />
                <PresetSlotGallery />
                <FaderGallery />
                <ToggleGallery />
                <ChoiceBoxGallery />
                <ButtonGallery />
                <KeySlotGallery />
                <RowGallery />
                <InlineInputGallery />
                <SwatchGallery />
                <LatchGallery />
                <ChipGallery />
                <SwitchGallery />
                <SliderGallery />
                <ReadoutGallery />
                <LedGallery />
                <MeterGallery />
                <DisplayGallery />
                <DevicePanelGallery />
                <DesignTokenGallery tokenCss={tokenCss} />
            </div>
        </main>
    );
}
