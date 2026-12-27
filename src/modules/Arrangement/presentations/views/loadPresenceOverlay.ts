type PresenceOverlayComponent = (typeof import('#/modules/Collaboration/presentations/views'))['PresenceOverlay'];

export const loadPresenceOverlay = async (): Promise<PresenceOverlayComponent> => {
    const { PresenceOverlay } = await import('#/modules/Collaboration/presentations/views');
    return PresenceOverlay;
};
