/**
 * Shell-side admission for renderer plugin commands during quit.
 *
 * The native shutdown cascade drains live plugin stores synchronously on the
 * JS thread and cannot take the async runtime gate without wedging exit. Closing
 * admission here, before `shutdown()` is called, is what keeps a `load_plugin`
 * still in flight from inserting an instance after the drain.
 */

/**
 * Exposed commands whose bodies touch live plugin runtimes or start plugin work.
 *
 * `apply_graph_commands` is here for the second reason rather than the first:
 * it is the native engine's only bootstrap (#1984), and the engine is what owns
 * the hosted plugin slots and the retirement reclaimer. One still in flight
 * when quit begins would spawn an audio stream *after* the cascade drained the
 * runtimes it feeds, which is the same insertion-after-the-drain hazard a late
 * `load_plugin` is closed for.
 *
 * `retire_native_engine` is here for both reasons: it drains `engine_plugins`,
 * closing each instance's editor and retiring its runtime, and it empties the
 * engine slot so the next `apply_graph_commands` boots a fresh engine. Admitted
 * after the cascade drained the runtimes, it would tear down instances the
 * cascade already owns and leave the shell answering a retire mid-exit.
 *
 * `set_preferred_buffer_frames`, `set_preferred_input_device`,
 * `set_preferred_output_device`, and `set_preferred_sample_rate` close at quit
 * alongside `retire_native_engine` for the same reason: each holds the plugin
 * runtime gate and drains the live engine (and dormant plugins for sample-rate
 * changes), closing editors and retiring runtimes as part of reconfiguration.
 *
 * `render_graph_offline` is here for both reasons too: it borrows each live
 * runtime to capture its state and constructs offline instances of its own.
 * Admitted after the cascade drained the runtimes, it would borrow ones the
 * cascade already retired and start plugin work on the way out. The sectioned
 * render's `begin_graph_offline` borrows and constructs the same way, and
 * `next_graph_offline_section` drives those offline instances' processing, so
 * both stay closed with it through the quit cascade.
 *
 * The engine transport commands are deliberately absent. `engine_transport_position`
 * only reads a published snapshot, and `engine_transport_set_maps` refuses outright
 * when no engine is running rather than bootstrapping one — so neither can insert
 * anything after the drain, and closing them would make the cursor freeze mid-quit
 * for no gain.
 */
import { APPLY_GRAPH_COMMANDS, RETIRE_NATIVE_ENGINE, SCAN_PLUGINS } from './commands.js';

export const PLUGIN_RUNTIME_COMMANDS = [
    APPLY_GRAPH_COMMANDS,
    'begin_graph_offline',
    'close_plugin_gui',
    'format_plugin_parameter_value',
    'get_plugin_parameters',
    'get_plugin_state_bytes',
    'load_plugin',
    'next_graph_offline_section',
    'open_plugin_gui',
    'read_plugin_tails',
    'render_graph_offline',
    RETIRE_NATIVE_ENGINE,
    SCAN_PLUGINS,
    'set_plugin_bypass',
    'set_plugin_parameter',
    'set_plugin_state_bytes',
    'set_preferred_buffer_frames',
    'set_preferred_input_device',
    'set_preferred_output_device',
    'set_preferred_sample_rate',
    'unload_plugin',
] as const;

export type PluginRuntimeCommand = (typeof PLUGIN_RUNTIME_COMMANDS)[number];

const PLUGIN_RUNTIME_COMMAND_SET: ReadonlySet<string> = new Set<string>(PLUGIN_RUNTIME_COMMANDS);

/** Whether a renderer command name touches the plugin runtime surface. */
export const isPluginRuntimeCommand = (command: string): command is PluginRuntimeCommand =>
    PLUGIN_RUNTIME_COMMAND_SET.has(command);

export type PluginCommandAdmission = {
    /** Whether the shell may still route this command to its backend. */
    readonly acceptsCommand: (command: string) => boolean;
    /** Called once when quit begins, before the native shutdown cascade. */
    readonly refusePluginCommands: () => void;
};

export const createPluginCommandAdmission = (): PluginCommandAdmission => {
    let accepting = true;

    return {
        acceptsCommand: (command) => !isPluginRuntimeCommand(command) || accepting,
        refusePluginCommands: () => {
            accepting = false;
        },
    };
};
