export type CollaborationStatusDot = 'live' | 'open' | 'work' | 'bad' | 'none';

export type WirePerson = {
    key: string;
    id: string;
    name: string;
    color: string;
    subtitle: string;
    wireVariant: 'live' | 'wait' | 'off';
    statusDot?: CollaborationStatusDot;
    statusLabel?: string;
    isLocal: boolean;
    isHost: boolean;
};
