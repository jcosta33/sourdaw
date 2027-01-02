/**
 * Plugin bridge types — DTOs for native plugin IPC.
 */

import { type QuarantinedPlugin, type ScannedPlugin } from '../../models/ScannedPlugin';

export type PluginParameter = {
    id: number;
    name: string;
    /**
     * The four numbers are `f64` host-side and `serde_json` sends a NaN or an
     * infinity as `null`, so they are typed as the wire answers. The absence is
     * resolved once, at the boundary that owns the DTO
     * (`toExternalPluginParameters`), to a non-finite number.
     */
    value: number | null;
    default_value: number | null;
    min_value: number | null;
    max_value: number | null;
    /**
     * The host declares this `Option<String>`, and a format that reports no unit
     * for a parameter sends `null`. Typed as the wire actually answers, so the
     * absence is resolved once, at the boundary that owns the DTO
     * (`toExternalPluginParameters`), instead of arriving as a `null` inside a
     * field every downstream reader has been told is a string.
     */
    unit: string | null;
    is_automatable: boolean;
    /** The plugin's own text for `value`, or `null` when it offers none. */
    display_text: string | null;
    /** 0 is continuous, 1 a toggle, more a stepped control. */
    step_count: number;
    /** The plugin marks the parameter as a list of named choices. */
    is_list: boolean;
    /** The plugin reports the parameter and nobody edits it, such as a meter. */
    is_read_only: boolean;
};

export type PluginInstance = {
    disposition?: 'loaded' | 'adopted';
    parameter_event_generation?: number;
    instance_id: string;
    plugin_id: string;
    name: string;
    parameters: PluginParameter[];
    is_active: boolean;
    /**
     * Raw CLAP latency in frames of the rate the plugin was activated with —
     * the engine rate the caller supplied. Informational only: the value is
     * reported again over the latency-change event, from a path with no caller
     * to ask, so `latency_ms` is the one figure compensation reads.
     */
    latency_samples: number;
    /** Latency in milliseconds, converted host-side at the activation sample rate. */
    latency_ms: number;
    /**
     * How long the plugin keeps sounding after its input stops — a reverb's
     * decay, a delay's repeats — in frames of the activation sample rate.
     *
     * Frames rather than the milliseconds latency is reported in: both formats
     * reserve the top of the range for a tail that never ends, and a converted
     * sentinel is an ordinary duration nothing can tell apart from a real one.
     *
     * The reading at load, and nothing later: a plugin that lengthens its decay
     * reports the new one over `plugin-tail-changed`.
     */
    tail_samples: number;
    /**
     * Where that load-time tail read falls in the one order the native host
     * takes every tail it reports in; see `PluginTailChange.sequence`. A figure
     * numbered at or below it was read before this load, so it belongs to an
     * earlier instance that held the same id.
     */
    tail_sequence: number;
    /**
     * The id this instance was given inside the native audio engine, or `null`
     * when the load succeeded but no engine was running to attach it to.
     *
     * `null` is a degraded load, not a failure: the plugin is instantiated and
     * its state is restorable, but it is in no rendering graph, so it processes
     * no audio until it is loaded again against a running engine. The engine
     * starts lazily on the first `apply_graph_commands` batch, so loading a
     * plugin before it runs is a legitimate flow, which is why the host returns
     * success — this field is how a caller tells the two apart.
     */
    engine_plugin_id: number | null;
};

/**
 * Payload of the `plugin-latency-changed` event: a native plugin reported a new
 * latency mid-session (it called `clap_host_latency.changed()` or
 * `request_restart()`, and the host re-queried it after a reactivation).
 */
export type PluginLatencyChange = {
    instance_id: string;
    /** Already converted host-side; see `PluginInstance.latency_ms`. */
    latency_ms: number;
};

/**
 * Payload of the `plugin-tail-changed` event: a native plugin reported a new
 * processing tail mid-session (a CLAP plugin called `clap_host_tail.changed()`,
 * and the host re-read the extension).
 */
export type PluginTailChange = {
    instance_id: string;
    /** Frames at the activation rate; see `PluginInstance.tail_samples`. */
    tail_samples: number;
    /**
     * Where this figure falls in the one order the native host takes every tail
     * it reports in, events and read answers alike: a larger sequence was read
     * later. Below 2^53, so a JSON number carries it exactly.
     */
    sequence: number;
};

/**
 * Payload of the `plugin-service-changed` event: the native host took a hosted
 * instance out of service or put it back. Mirrors the Rust struct
 * `PluginServiceChanged`.
 */
export type PluginServiceChange = {
    instance_id: string;
    /** Why the host stopped serving the instance; `null` means back in service. */
    out_of_service_reason: string | null;
};

/**
 * One instance's tail as `read_plugin_tails` answers it: the figure the plugin
 * reports now, asked for rather than pushed. An instance the host could not
 * reach is absent from the answer, never present with a guessed tail.
 */
export type PluginTailReading = {
    instance_id: string;
    /** Frames at the activation rate; see `PluginInstance.tail_samples`. */
    tail_samples: number;
    /**
     * Where this figure falls in the one order the native host takes every tail
     * it reports in, events and read answers alike: a larger sequence was read
     * later. Below 2^53, so a JSON number carries it exactly.
     */
    sequence: number;
};

/**
 * What `readPluginTails` came back with. A host that did not answer in time is
 * its own outcome, not an empty answer: an empty answer means the host reached
 * no instance, which is worth asking again, and a silent host is not.
 */
export type PluginTailReadResult = { kind: 'answered'; readings: PluginTailReading[] } | { kind: 'timed-out' };

/**
 * Payload of `plugin-gui-closed`, pushed when the OS ended a plugin editor
 * window the app did not close itself — a title-bar click, or the cascade that
 * follows the owner window being destroyed.
 */
export type PluginGuiClosed = {
    instance_id: string;
    /**
     * The host window label of the opening the OS closed. A newer opening of
     * the same instance has its own label, so a late report for an older
     * window does not close the editor now on screen.
     */
    window_label: string;
};

/**
 * Payload of `plugin-state-dirty`, pushed after a plugin reported that its own
 * state changed — a knob moved in its editor, a preset loaded inside it.
 *
 * It names the instance and nothing else: the plugin reports that something
 * changed, never what, so the project can only conclude it has unsaved work.
 */
export type PluginStateDirty = {
    instance_id: string;
};

/**
 * Payload of `plugin-parameters-rescanned`, pushed after a plugin announced that
 * its parameter contract moved — a preset load that renames, rescales or
 * re-declares controls.
 *
 * It names the instance and nothing else: the fresh list is read back through
 * `get_plugin_parameters`, so the contract has exactly one wire shape.
 */
export type PluginParametersRescanned = {
    instance_id: string;
};

/**
 * What one plugin-originated parameter event is.
 *
 * `gesture_begin` and `gesture_end` bracket the edits a user makes while holding
 * a control in the plugin's own editor, which is what lets a recorder tell a
 * held ride from a run of separate nudges.
 */
export type PluginParameterEventKind = 'gesture_begin' | 'value' | 'gesture_end';

/**
 * One edit a plugin made to one of its own parameters.
 *
 * `value` is present only on a `value` event: a gesture boundary reports that
 * the user took hold or let go and carries no setting.
 */
export type PluginParameterEvent = {
    param_id: number;
    kind: PluginParameterEventKind;
    value?: number;
    editor?: true;
    cancelled?: true;
};

/**
 * Payload of `plugin-parameter-events`: one instance's edits, in the order the
 * plugin produced them.
 *
 * Batched because a continuous ride emits a value per audio block, and one
 * message per edit would put thousands of round trips a second on the renderer
 * for a single knob.
 */
export type PluginParameterEvents = {
    instance_id: string;
    generation?: number;
    events: PluginParameterEvent[];
};

export type ScanResult = {
    plugins: ScannedPlugin[];
    /** What went wrong: an unreadable root, a failed candidate, a safety limit. */
    errors: string[];
    /**
     * What the scan wants the user to know about a run that did not go wrong —
     * today, the reason a recognised plugin format is not loaded.
     *
     * Separate from `errors` because a refused format's folders are scanned
     * like any other: on the error channel, a user who owns one plugin in a
     * format Sourdaw does not host would see every scan report as failed.
     */
    notices: string[];
    scan_duration_ms: number;
    /** Candidates the scan skipped because a prior helper crash or hang quarantined them. */
    quarantined: QuarantinedPlugin[];
    /** Whether the walk reached every candidate under every authorized root. */
    complete: boolean;
    /** The candidate paths this walk reached — the only rows this result is authoritative for. */
    scanned_paths: string[];
    total_candidates?: number;
    scanned_candidates?: number;
    next_offset?: number;
};

export type PluginGuiInfo = {
    has_gui: boolean;
    is_open: boolean;
    width: number;
    height: number;
    /**
     * The host window label of the editor this answer opened. The OS-close
     * report names the same label, which is how a late answer is told from the
     * editor that replaced it.
     */
    window_label: string;
};

/**
 * One folder the user granted as an additional plugin scan root, as
 * `get_plugin_folder_grants` answers it.
 *
 * `unavailable_reason` is `null` when the folder can be scanned now, and
 * otherwise says why it cannot — a removed drive, a folder deleted since it
 * was granted. An unavailable grant stays listed so the user can remove it.
 */
export type PluginFolderGrant = {
    path: string;
    unavailable_reason: string | null;
};

/** What asking the desktop shell to pick and grant a plugin folder came to. */
export type PluginFolderAddResult =
    { status: 'cancelled' } | { status: 'granted'; path: string } | { status: 'refused'; reason: string };
