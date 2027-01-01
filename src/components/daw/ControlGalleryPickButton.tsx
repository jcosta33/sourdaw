import { useState, type ReactElement } from 'react';

import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';

import { DawPickButton } from './DawPickButton';

const PATCHES = ['Sub bass', 'Glass pad', 'A patch with a name far too long for its field'] as const;

export function PickButtonDemo(): ReactElement {
    const [patch, setPatch] = useState<string>(PATCHES[0]);
    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <DawPickButton aria-label={`Gallery patch: ${patch}`} className="w-40">
                        {patch}
                    </DawPickButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuRadioGroup value={patch} onValueChange={setPatch}>
                        {PATCHES.map((name) => (
                            <DropdownMenuRadioItem key={name} value={name}>
                                {name}
                            </DropdownMenuRadioItem>
                        ))}
                    </DropdownMenuRadioGroup>
                </DropdownMenuContent>
            </DropdownMenu>
            <DawPickButton disabled>Unavailable patch</DawPickButton>
            <DawPickButton size="slot" inlineLabel="Model">
                Slot value
            </DawPickButton>
            <DawPickButton size="slot" inlineLabel="Model" disabled>
                Unavailable slot value
            </DawPickButton>
        </>
    );
}
