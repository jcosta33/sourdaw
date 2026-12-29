import { type AudioGraphHostedParameterTouchCommand } from '../../models/AudioGraphBackend';

export type NativeHostedTouchOwner = {
    command: AudioGraphHostedParameterTouchCommand;
    status: 'pending' | 'held' | 'unobserved';
    incarnation?: string;
    isCurrent: () => boolean;
};

export const nativeHostedTouchOwners = new Map<string, NativeHostedTouchOwner>();
