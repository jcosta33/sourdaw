import { type ReactElement, type Ref } from 'react';

import { Plus } from 'lucide-react';

import { DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { menuBtnClass } from '#/utils/UI/contextMenuStyles';

import { type Track } from '../../../models/TrackViewTypes';

type AddSendMenuProps = {
    ref: Ref<HTMLButtonElement>;
    /** Buses the track can feed and does not feed yet. */
    buses: readonly Track[];
    onOpen: () => void;
    onAddSend: (busId: string) => void;
    /** Focus left the key while its menu was closed. */
    onLeave: () => void;
    onCreateBus: () => void;
    onCloseAutoFocus: (event: Event) => void;
};

export const AddSendMenu = ({
    ref,
    buses,
    onOpen,
    onAddSend,
    onLeave,
    onCreateBus,
    onCloseAutoFocus,
}: AddSendMenuProps): ReactElement => (
    <DropdownMenu
        onOpenChange={(open) => {
            if (open) {
                onOpen();
            }
        }}
    >
        <DropdownMenuTrigger asChild>
            <Button
                ref={ref}
                size="icon-sm"
                aria-label="Add send"
                onBlur={(event) => {
                    // Opening the menu takes focus into it, which is not leaving the key.
                    if (event.currentTarget.getAttribute('aria-expanded') !== 'true') {
                        onLeave();
                    }
                }}
            >
                <Plus className="size-4" />
            </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
            align="end"
            sideOffset={4}
            aria-label="Add send"
            className={cn('daw-floating-surface w-48 p-0', MENU_PANEL_CLASS_NAME)}
            onCloseAutoFocus={onCloseAutoFocus}
        >
            {buses.map((bus) => (
                <DropdownMenuItem
                    key={bus.id}
                    className={cn(menuBtnClass, 'text-foreground')}
                    title={bus.name}
                    onSelect={() => onAddSend(bus.id)}
                >
                    <span className="truncate">{bus.name}</span>
                </DropdownMenuItem>
            ))}
            {buses.length > 0 ? <DawMenuSeparator /> : null}
            <DropdownMenuItem className={cn(menuBtnClass, 'text-foreground')} onSelect={onCreateBus}>
                Create Bus
            </DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
);
