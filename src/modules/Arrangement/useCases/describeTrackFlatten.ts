import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

/** The question every flatten of a frozen track asks, so that it reads the same wherever it is asked. */
export function describeTrackFlatten({ name }: { name: string }): ConfirmUserOptions {
    return {
        title: `Flatten “${name}”?`,
        fate: {
            removes: { what: 'Its clips and devices', detail: 'One rendered audio clip takes their place' },
            undo: 'Only until you leave this arrangement, branch or project',
        },
        confirmLabel: 'Flatten',
        cancelLabel: 'Cancel',
        variant: 'danger',
    };
}
