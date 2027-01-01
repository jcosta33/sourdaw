import { useState, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { PickButtonDemo } from './ControlGalleryPickButton';
import { GallerySection } from './ControlGallerySection';
import { TitleTabsDemo } from './ControlGalleryTitleRow';
import { DawCompactSelect } from './DawCompactSelect';
import { DawKeySlot } from './DawKeySlot';
import { DawTabStrip } from './DawTabStrip';
import { DeviceControlReason } from './DeviceControlReason';
import { DeviceKnob } from './DeviceKnob';

const SLOT_CHOICES = ['Clean', 'Warm', 'Hard'] as const;
const COLUMN_CHOICES = ['Sine', 'Saw', 'Square', 'Pulse', 'Noise', 'Sub', 'FM', 'Ring'] as const;
const DEVICE_KNOB_SIZES = [
    { size: 'panel-xs', name: 'Attack', valueText: '12 ms' },
    { size: 'panel-sm', name: 'Release', valueText: '180 ms' },
    { size: 'panel', name: 'Ratio', valueText: '4.0:1' },
    { size: 'panel-lg', name: 'Threshold', valueText: '-18.0 dB' },
] as const;
const STRIP_SIZES = ['regular', 'browser', 'panel'] as const;
const STRIP_ITEMS = [
    { id: 'shape', label: 'Shape' },
    { id: 'motion', label: 'Motion' },
    { id: 'space', label: 'Space' },
];
const SELECT_SIZES = ['micro', 'sm', 'panel'] as const;

function PanelKeySlotGallery(): ReactElement {
    const [choice, setChoice] = useState<string>('Clean');
    const [column, setColumn] = useState<string>('Sine');
    return (
        <GallerySection title="Panel key slot">
            {[false, true].map((fullWidth) => (
                <div key={String(fullWidth)} className="w-64">
                    <DawKeySlot
                        size="panel"
                        fullWidth={fullWidth}
                        role="group"
                        aria-label={fullWidth ? 'Equal panel keys' : 'Grown panel keys'}
                    >
                        {SLOT_CHOICES.map((label) => (
                            <Button
                                key={label}
                                variant="segment"
                                size="panel-segment"
                                aria-pressed={choice === label}
                                disabled={label === 'Hard'}
                                onClick={() => setChoice(label)}
                            >
                                {label}
                            </Button>
                        ))}
                    </DawKeySlot>
                </div>
            ))}
            <div className="w-64">
                <DawKeySlot size="panel" keepKeyWidths role="group" aria-label="Packed panel keys">
                    {COLUMN_CHOICES.map((label) => (
                        <Button
                            key={label}
                            variant="segment"
                            size="panel-segment"
                            aria-pressed={column === label}
                            onClick={() => setColumn(label)}
                        >
                            {label}
                        </Button>
                    ))}
                </DawKeySlot>
            </div>
            <div className="w-64">
                <DawKeySlot
                    size="panel"
                    columns={{ most: 4, minWidth: 48 }}
                    role="group"
                    aria-label="Column panel keys"
                >
                    {COLUMN_CHOICES.map((label) => (
                        <Button
                            key={label}
                            variant="segment"
                            size="panel-segment"
                            aria-pressed={column === label}
                            onClick={() => setColumn(label)}
                        >
                            {label}
                        </Button>
                    ))}
                </DawKeySlot>
            </div>
        </GallerySection>
    );
}

function TabStripGallery(): ReactElement {
    const [activeId, setActiveId] = useState('shape');
    return (
        <GallerySection title="Tab strip">
            {STRIP_SIZES.map((size) => (
                <DawTabStrip
                    key={size}
                    label={`${size} tabs`}
                    idPrefix={`gallery-${size}-tab`}
                    items={STRIP_ITEMS}
                    activeId={activeId}
                    onChange={setActiveId}
                    size={size}
                />
            ))}
            <TitleTabsDemo />
        </GallerySection>
    );
}

function SelectGallery(): ReactElement {
    return (
        <GallerySection title="Select">
            {SELECT_SIZES.map((size) => (
                <DawCompactSelect key={size} size={size} aria-label={`size ${size} select`}>
                    <option>size {size}</option>
                </DawCompactSelect>
            ))}
            <DawCompactSelect size="panel" aria-label="Disabled panel select" disabled>
                <option>Unavailable</option>
            </DawCompactSelect>
            <PickButtonDemo />
        </GallerySection>
    );
}

function DeviceKnobGallery(): ReactElement {
    return (
        <GallerySection title="Device knob">
            {DEVICE_KNOB_SIZES.map(({ size, name, valueText }) => (
                <DeviceKnob key={size} size={size} name={name} valueText={valueText} value={60} onChange={() => {}} />
            ))}
            <DeviceKnob
                size="panel"
                name="Makeup"
                valueText="0.0 dB"
                value={50}
                onChange={() => {}}
                disabled
                title="Makeup is automatic in this mode."
            />
        </GallerySection>
    );
}

function DimmedKnobGallery(): ReactElement {
    const [drive, setDrive] = useState(50);
    return (
        <GallerySection title="Dimmed knob">
            <DeviceControlReason reason="Drive has no effect while its stage is off. You can still set it.">
                {(reasonId) => (
                    <DeviceKnob
                        size="panel"
                        name="Drive"
                        valueText={`${Math.round(drive)}%`}
                        value={drive}
                        onChange={setDrive}
                        dimmed
                        aria-describedby={reasonId}
                    />
                )}
            </DeviceControlReason>
            <DeviceControlReason reason="Tone is set by the current mode, so it cannot be changed here.">
                {(reasonId) => (
                    <DeviceKnob
                        size="panel"
                        name="Tone"
                        valueText="50%"
                        value={50}
                        onChange={() => {}}
                        dimmed
                        disabled
                        aria-describedby={reasonId}
                    />
                )}
            </DeviceControlReason>
        </GallerySection>
    );
}

function GrooveGallery(): ReactElement {
    return (
        <GallerySection title="Groove">
            <div className="flex w-64 flex-col gap-2 text-xs text-text-secondary">
                <span>Above</span>
                <div aria-hidden="true" className="daw-groove-x h-0.5 w-full" />
                <span>Below</span>
            </div>
            <div className="flex items-center gap-2 text-xs text-text-secondary">
                <span>Left</span>
                <div aria-hidden="true" className="daw-groove-y h-12 w-0.5" />
                <span>Right</span>
            </div>
        </GallerySection>
    );
}

/** The device panel sizes of the controls that have no section of their own above, and the groove. */
export function DevicePanelGallery(): ReactElement {
    return (
        <>
            <PanelKeySlotGallery />
            <TabStripGallery />
            <SelectGallery />
            <DeviceKnobGallery />
            <DimmedKnobGallery />
            <GrooveGallery />
        </>
    );
}
