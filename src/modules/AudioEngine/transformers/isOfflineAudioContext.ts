export function isOfflineAudioContext(context: BaseAudioContext): context is OfflineAudioContext {
    return typeof OfflineAudioContext !== 'undefined' && context instanceof OfflineAudioContext;
}
