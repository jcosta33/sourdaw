import { type ComponentProps, type ReactElement, type Ref } from 'react';

import { Plus } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Button } from '#/components/ui/button';

type SetlistEmptyStateProps = {
    addRef: Ref<HTMLButtonElement>;
    addFocusHandlers: Pick<ComponentProps<'button'>, 'onFocus' | 'onBlur' | 'onPointerDown'>;
    onAdd: (byKeyboard: boolean) => void;
};

export const SetlistEmptyState = ({ addRef, addFocusHandlers, onAdd }: SetlistEmptyStateProps): ReactElement => (
    <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="m-auto">
            <DawEmptyState
                plain
                title="No songs yet"
                description="Add songs to build a live set for this project."
                action={
                    <Button
                        ref={addRef}
                        size="xs"
                        aria-label="Add setlist item"
                        data-testid="setlist-add-item"
                        data-setlist-control="empty-add"
                        onClick={(event) => onAdd(event.detail === 0)}
                        {...addFocusHandlers}
                    >
                        <Plus className="size-3" aria-hidden="true" />
                        Add
                    </Button>
                }
            />
        </div>
    </div>
);
