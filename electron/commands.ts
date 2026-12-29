/**
 * The command surface the shell exposes to the renderer (REQ-004).
 *
 * Two lists, and the boundary between them is the whole security model of the
 * IPC layer: a command in `EXPOSED_COMMANDS` gets an `ipcMain.handle`
 * registration and a preload path; a command in `DENIED_COMMANDS` gets neither,
 * so the renderer cannot name it at all.
 *
 * ## Where these names come from
 *
 * - **Registered** — every renderer-invokable `#[napi]` item in
 *   `crates/sourdaw-native/src/addon/mod.rs`, minus the shell-plumbing methods
 *   the spec pins by name. That is the set of command bodies the product
 *   ships.
 * - **Exposed** — the product's decision about what a renderer may invoke.
 *   This list is that decision's record: exposing a command means reviewing
 *   its body as renderer-reachable attack surface, and every entry must have a
 *   production caller in `src/`.
 * - **Denied** — registered minus exposed. They keep their bodies and stay
 *   reachable in-process (the exit cascade closes plugin editors through one
 *   of them), but no renderer may ask for them.
 *
 * `commands.spec.ts` re-derives the registered set from the Rust source at
 * test time and fails unless these two lists partition it exactly, so adding
 * a Rust command without deciding which side of this boundary it falls on
 * cannot pass silently. A list pinned by a hand-copied count instead would
 * pass while blind to exactly that.
 */

/**
 * Exposed commands this shell branches on by name instead of routing
 * generically, named once here because more than one file compares against
 * each: `scan_plugins` has a separate process for its backend (`appIpc.ts`),
 * `apply_graph_commands` is the native engine's lazy bootstrap and the
 * power-save start signal, and `retire_native_engine` is the shell-visible
 * moment its audio stream is gone (`main.ts`); `pluginCommandAdmission.ts`
 * closes all three at quit. Each is a member of `EXPOSED_COMMANDS` below, and
 * the renderer-side argument table restates the same names with
 * `src/utils/sourdawCommandArguments.ts` as its owner (no import route crosses
 * the shell boundary; `__tests__/commands.spec.ts` pins both sides against the
 * Rust source).
 */
export const APPLY_GRAPH_COMMANDS = 'apply_graph_commands';
export const RETIRE_NATIVE_ENGINE = 'retire_native_engine';
export const SCAN_PLUGINS = 'scan_plugins';

/** Commands whose addon arguments begin with the shell's window and document witness. */
export const HOSTED_DOCUMENT_COMMANDS: ReadonlySet<string> = new Set(['load_plugin', 'set_plugin_state_bytes']);

/**
 * Commands the renderer may invoke.
 *
 * Sorted, because the order carries no meaning and a sorted list makes an
 * addition a one-line diff at the right place rather than an append anywhere.
 */
export const EXPOSED_COMMANDS = [
    'abort_export_files',
    'agent_asset_cleanup',
    'agent_asset_finalize_export',
    'agent_asset_import',
    'agent_asset_register_handle',
    'agent_asset_stage_export',
    'analyze_pitch',
    'append_export_file',
    APPLY_GRAPH_COMMANDS,
    'arm_recording',
    'arm_retrospective_capture',
    'begin_export_file',
    'begin_graph_offline',
    'begin_levain_bank',
    'cancel_graph_offline',
    'cancel_provider_gateway_request',
    'close_midi_input',
    'close_plugin_gui',
    'close_provider_gateway_session',
    'close_push_transport',
    'commit_export_files',
    'commit_levain_bank',
    'commit_pitch_edit',
    'create_crumbs',
    'crumbs_all_sound_off',
    'crumbs_pad_audition_off',
    'crumbs_pad_audition_on',
    'denoise_audio',
    'destroy_crumbs',
    'detect_onsets',
    'detect_smart_loop_points',
    'disarm_retrospective_capture',
    'engine_master_pcm_chunk',
    'engine_rt_diagnostics',
    'engine_transport_position',
    'engine_transport_set_maps',
    'format_plugin_parameter_value',
    'get_crumbs_dropped_sample_writes',
    'get_crumbs_position',
    'get_crumbs_recording_state',
    'get_default_plugin_paths',
    'get_plugin_folder_grants',
    'get_plugin_parameters',
    'get_plugin_state_bytes',
    'get_waveform_peaks',
    'is_scan_path_authorized',
    'list_directory',
    'list_midi_inputs',
    'load_cached_whisper_model',
    'load_plugin',
    'load_sample',
    'map_graph_batch',
    'next_graph_offline_section',
    'open_midi_input',
    'open_plugin_gui',
    'open_provider_gateway_session',
    'open_push_transport',
    'parse_scl',
    'provider_gateway_request',
    'read_clap_aux_outputs',
    'read_file_bytes',
    'read_plugin_tails',
    'register_levain_sample',
    'register_timeline_material',
    'register_timeline_sample',
    'release_levain_bank',
    'render_graph_offline',
    RETIRE_NATIVE_ENGINE,
    'revoke_plugin_folder_grant',
    SCAN_PLUGINS,
    'seal_export_file',
    'send_push_midi',
    'set_crumbs_mode',
    'set_crumbs_param',
    'set_plugin_bypass',
    'set_plugin_parameter',
    'set_plugin_state_bytes',
    'stop_recording',
    'store_verified_whisper_model',
    'timeline_sample_lifecycle',
    'unload_plugin',
    'write_file_bytes',
    'write_push2_display',
] as const;

/**
 * Commands with no handler and no preload path.
 *
 * Every command here except the Link group was already withheld from the
 * renderer under the Tauri shell, and for a reason that survived the shell
 * change: a bulk plugin-GUI operation belongs to the exit cascade rather than
 * to a page, LAN discovery is not renderer-driven, and the raw audio-file and
 * whisper-model paths are reachable only through the narrower commands that
 * wrap them.
 *
 * The Link transport commands (`enable_link`, `disable_link`,
 * `set_link_tempo`, `get_link_status`, `link_start_playing`,
 * `link_stop_playing`) are that exception, and are denied for a different
 * reason: Tauri's `allow-sourdaw-commands` capability granted all of them to
 * the main window (`src-tauri/permissions/sourdaw-commands.toml`), and they
 * carried into `EXPOSED_COMMANDS` unchanged at the Tauri-to-Electron cutover.
 * The callers that grant was written for were already gone by then. The
 * transport UI's Link toggle went in jcosta33/sourdaw#1640, and `4497e0047`
 * (jcosta33/sourdaw#2039) deleted the `linkBridge` repositories, the `link`
 * use cases and `linkStatusStore` as orphaned — hours before `2b67adcd7`
 * created this shell's surface, which is why the grants arrived callerless.
 * Nothing in `src/` has invoked them since.
 *
 * The reason that outlasts any of that: Link is a declared-unsupported
 * capability surface. `crates/sourdaw-native/src/commands/link.rs` answers
 * every one of these with `supported: false` and a "not implemented in this
 * build" message, and `crates/sourdaw-native/AGENTS.md` pins that no native
 * Link library is linked. Exposing them would widen the renderer's reach onto
 * stubs, so they stay denied until Link is implemented and a caller exists.
 *
 * The offline graph commands (`map_graph_batch`, `register_timeline_sample`,
 * `render_graph_offline`) are exposed as of the D3.c.2 cutover
 * (jcosta33/sourdaw#2225): desktop offline export selects the native engine in
 * `selectOfflineRenderEngine`, which reaches them through
 * `src/modules/AudioEngine/repositories/nativeGraph/nativeGraphTransport.ts`.
 * `cancel_graph_offline` joined them when the export's Cancel began stopping a
 * native render in flight (jcosta33/sourdaw#4592): it names only a render id
 * the renderer itself minted, and stops nothing but that render.
 * `apply_graph_commands` joined them at the first live-cutover slice
 * (jcosta33/sourdaw#3066), with the production caller the exposure law
 * requires: playback start applies the session's topology through
 * `startNativeLiveGraphSession`, and that first batch is also what boots the
 * native engine. It is the one exposed command that can *start* an audio
 * stream, which is why `pluginCommandAdmission` closes it with the plugin
 * runtime surface at quit.
 *
 * The Levain bank commands (`begin_levain_bank`, `register_levain_sample`,
 * `commit_levain_bank`, `release_levain_bank`) join them for the same reason
 * and through the same file: a native Levain device has no body until the bank
 * it names is staged on the native side, so the renderer that already decodes a
 * bank for its worklet stages the same material through
 * `nativeGraphTransport.ts`, and releases it there when its own lease on the
 * instrument ends. They carry decoded PCM, a zone layout and a bank key and
 * nothing else — no path, no handle, and no reach outside the sampler's own
 * store.
 *
 * `grant_path` is denied for the reason it exists (jcosta33/sourdaw#3313). It
 * is the only way to widen what the native file commands will touch, so a
 * renderer able to name it could grant itself the user directories those
 * commands used to admit outright. The main process calls it directly on the
 * addon, for the path a native dialog is about to return, which is what makes
 * "the user picked this" the only way a path becomes reachable.
 *
 * `grant_plugin_folder` is denied for the same reason as `grant_path`
 * (jcosta33/sourdaw#6574): it widens the roots `scan_plugins` loads plugin
 * code from. The main process calls it on the addon with the folder its own
 * picker returned, on a channel that takes no path from the renderer. Its
 * read and revoke counterparts, `get_plugin_folder_grants` and
 * `revoke_plugin_folder_grant`, are exposed: listing grants reveals only
 * folders the user picked, and revoking one can only narrow what is scanned.
 *
 * `begin_renderer_session` is denied like `grant_path` for the reason it
 * exists (jcosta33/sourdaw#4752): it is the main process's own admission of a
 * renderer session — the bump that strands every retrospective arm the
 * previous renderer left in flight — and the shell calls it directly on the
 * addon when it creates a session window and when a session window's page
 * finishes loading. A renderer able to name it could strand a successor
 * session's arm arbitrarily.
 *
 * `send_plugin_midi` is denied for a reason of its own: it is block-immediate
 * and carries no timing contract. It hands a plugin one note at the head of
 * whichever block it is next given, because a note struck on a keyboard has no
 * timeline position to stamp it against — which makes it the wrong shape for
 * arranged material entirely. Notes that do have a position travel as
 * `schedule-midi` and `clear-midi` commands inside `apply_graph_commands`,
 * where the pair that rewrites a bar shares one batch and so one visibility on
 * the audio thread. A renderer able to name this command could only play a
 * note late and out of order beside them.
 *
 * `is_plugin_gui_supported` moved here from the exposed list when its
 * renderer repository was retired (#2307): the inspector reads editor
 * capability through `resolvePluginEditorCapability`, so no `src/` caller
 * invokes the command. Exposing a command requires a production caller, so
 * it stays denied until one exists. `get_plugin_parameters` was retired in
 * the same change and restored: `refreshExternalPluginParameters` re-reads a
 * loaded instance's parameters through it whenever the automation menu or
 * panel opens, so its caller never went away.
 *
 * The raw native CRDT document commands are denied because project truth and
 * synchronization use the browser Automerge repository. Their renderer
 * repository wrappers have no product consumers: a wrapper's command-name
 * literal does not justify granting native document access. The Rust bodies
 * remain available in-process; a renderer grant requires a real caller and
 * reviewed request-validation and decoding bounds.
 */
export const DENIED_COMMANDS = [
    'begin_renderer_session',
    'cancel_dictation',
    'capture_grouped_project_take',
    'capture_project_take',
    'close_all_plugin_guis',
    'collab_apply_change',
    'collab_create_project',
    'collab_get_document_state',
    'collab_get_nearby_sessions',
    'collab_load_bundle',
    'collab_merge_bundle',
    'collab_save_bundle',
    'collab_start_advertising',
    'collab_start_browsing',
    'collab_stop_advertising',
    'collab_stop_browsing',
    'detect_sample_pitch',
    'disable_link',
    'enable_link',
    'get_asr_status',
    'get_link_status',
    'grant_path',
    'grant_plugin_folder',
    'hide_all_plugin_guis',
    'is_plugin_gui_supported',
    'link_start_playing',
    'link_stop_playing',
    'load_whisper_model',
    'read_audio_file',
    'send_plugin_midi',
    'set_hosted_plugin_document',
    'set_link_tempo',
    'show_all_plugin_guis',
    'start_dictation',
    'stop_dictation',
    'write_audio_file',
] as const;

export type ExposedCommand = (typeof EXPOSED_COMMANDS)[number];

const EXPOSED_COMMAND_SET: ReadonlySet<string> = new Set<string>(EXPOSED_COMMANDS);

/** Whether the renderer is allowed to name this command. */
export const isExposedCommand = (command: string): command is ExposedCommand => EXPOSED_COMMAND_SET.has(command);

/**
 * The `ipcMain` channel one command is handled on.
 *
 * One channel per command rather than one shared channel carrying the name,
 * so "registers a handler for exactly the exposed commands" is a property of
 * the channel table and not of a branch inside a single handler. A denied
 * command has no channel to reach.
 */
export const commandChannel = (command: string): string => `sourdaw:invoke:${command}`;

/**
 * The addon method that implements a command.
 *
 * `#[napi]` publishes Rust `snake_case` items under `camelCase` JS names, so the
 * wire name and the method name differ by convention alone. Translating here
 * keeps the wire in the product's own vocabulary — the renderer and the
 * fixtures all say `get_plugin_state_bytes` — while calling the addon by the
 * name it actually exports.
 */
export const addonMethodName = (command: string): string =>
    command.replaceAll(/_([a-z0-9])/gu, (_match, character: string) => character.toUpperCase());
