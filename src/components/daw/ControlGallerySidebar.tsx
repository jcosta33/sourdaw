import { useState, type ReactElement } from 'react';

import { GallerySection } from './ControlGallerySection';
import { DawCompactInput } from './DawCompactInput';
import { DawCompactSelect } from './DawCompactSelect';
import { DawFoldRow } from './DawFoldRow';
import { DawSegmentGroup } from './DawSegmentGroup';
import { DawSwatchRow } from './DawSwatchRow';
import { DeviceKnob } from './DeviceKnob';

const SEGMENTS = [
    { value: 'original', label: 'Original' },
    { value: 'denoised', label: 'Denoised' },
    { value: 'difference', label: 'Difference', disabled: true },
] as const;

const FOLD_ROWS = [
    { id: 'control-gallery-fold-timing', label: 'Timing', value: '1/16 swing', startsExpanded: false },
    { id: 'control-gallery-fold-shaping', label: 'Shaping', value: undefined, startsExpanded: true },
] as const;

const SPREAD_SWATCHES = ['amber', 'cyan', 'peach', 'lavender', 'mint', 'rose', 'indigo', 'sage', 'copper'].map(
    (name) => ({ value: `var(--color-accent-${name})`, label: `Sidebar ${name}` })
);

const CARD_KNOBS = [
    { name: 'Attack', valueText: '12 ms' },
    { name: 'Decay', valueText: '80 ms' },
    { name: 'Sustain', valueText: '-6 dB' },
    { name: 'Release', valueText: '180 ms' },
] as const;

function SidebarFields(): ReactElement {
    const [segment, setSegment] = useState<(typeof SEGMENTS)[number]['value']>('original');
    return (
        <>
            <DawCompactInput size="sidebar" aria-label="Sidebar field" defaultValue="1.5 beats" />
            <DawCompactInput size="sidebar" aria-label="Disabled sidebar field" defaultValue="4 beats" disabled />
            <DawCompactSelect size="sidebar" aria-label="Sidebar dropdown" defaultValue="repitch">
                <option value="repitch">Repitch</option>
                <option value="stretch">Stretch</option>
            </DawCompactSelect>
            <DawCompactSelect size="sidebar" aria-label="Disabled sidebar dropdown" disabled>
                <option>Unavailable</option>
            </DawCompactSelect>
            <DawSegmentGroup label="Sidebar segments" options={SEGMENTS} value={segment} onChange={setSegment} />
        </>
    );
}

function SidebarFold({ id, label, value, startsExpanded }: (typeof FOLD_ROWS)[number]): ReactElement {
    const [expanded, setExpanded] = useState<boolean>(startsExpanded);
    return (
        <div>
            <DawFoldRow label={label} value={value} expanded={expanded} onExpandedChange={setExpanded} panelId={id} />
            {expanded ? (
                <p id={id} className="text-[11px] text-text-secondary">
                    Settings of the {label.toLowerCase()} section.
                </p>
            ) : null}
        </div>
    );
}

export function SidebarControlGallery(): ReactElement {
    const [color, setColor] = useState('var(--color-accent-amber)');
    return (
        <GallerySection title="Sidebar controls">
            <div className="flex w-[228px] flex-col gap-3">
                <SidebarFields />
                {FOLD_ROWS.map((row) => (
                    <SidebarFold key={row.id} {...row} />
                ))}
                <DawSwatchRow colors={SPREAD_SWATCHES} value={color} onChange={setColor} spread />
                <div className="grid grid-cols-4 gap-1">
                    {CARD_KNOBS.map(({ name, valueText }) => (
                        <DeviceKnob
                            key={name}
                            size="card"
                            name={name}
                            valueText={valueText}
                            value={60}
                            onChange={() => {}}
                        />
                    ))}
                </div>
            </div>
        </GallerySection>
    );
}
