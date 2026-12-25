export type ExternalPluginRemoteStateNotice = Readonly<{
    stateChunk: string;
    authorityToken: object;
    message: string;
    outcome: 'conflict' | 'not-applied';
}>;

/**
 * The non-applied collaborator update notice written by
 * `reconcileExternalPluginState` for each loaded instance, remembered so that
 * higher-priority slot messages (restore failure, no engine, out of service)
 * win and later clearing only retracts this notice.
 */
export const externalPluginRemoteStateMessages = new Map<string, ExternalPluginRemoteStateNotice>();
