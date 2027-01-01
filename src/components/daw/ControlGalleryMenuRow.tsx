import { useState, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '#/components/ui/dropdown-menu';

import { GallerySection } from './ControlGallerySection';
import { DropdownMenuSegmentRow } from './DropdownMenuSegmentRow';

const WIDTHS = [
    { value: 'narrow', label: 'Narrow' },
    { value: 'normal', label: 'Normal' },
    { value: 'wide', label: 'Wide', disabled: true },
] as const;

export function MenuRowGallery(): ReactElement {
    const [width, setWidth] = useState<(typeof WIDTHS)[number]['value']>('normal');
    return (
        <GallerySection title="Menu row">
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button>Open menu row</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-[264px]">
                    <DropdownMenuSegmentRow label="Strips" options={WIDTHS} value={width} onChange={setWidth} />
                </DropdownMenuContent>
            </DropdownMenu>
        </GallerySection>
    );
}
