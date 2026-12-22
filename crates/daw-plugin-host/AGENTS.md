# crates/daw-plugin-host — Agent Guidelines

Native audio plugin hosting, parameter mapping, state serialization, and GUI window embedding lifecycle.

## Domain Ownership

- Owns plugin instantiation, parameter enumeration, preset loading, and host callback implementations for every hosted format (`clap-sys`, `vst3`, `libloading`).
- Owns plugin scan policies and child-process worker isolation (`plugin_scan_worker`).
- Does not own built-in device DSP (`daw-dsp`), timeline clip sequencing (`Arrangement`), or Electron IPC routing (`electron/`).

## Invariants & Constraints

- **One seam per format**: A format is hosted through the shared `AudioPlugin` / `HostedPluginRuntime` seam and dispatched by `HostedRuntime`, never by a second code path beside it. A format Sourdaw does not host is refused by name with its reason (ADR 0031); it is never advertised, and it never reaches a loader.
- **Format answers come from the plugin**: A capability the host publishes — MIDI acceptance, port counts, an editor — is the plugin's own answer for that format, never a constant standing in for one. A value the host could not ask for is published with the reason it could not.
- **Trademark**: VST is a registered trademark of Steinberg Media Technologies GmbH. Prose that names the format carries the attribution; no Steinberg logo ships.
- **Scan Policy & Worker Isolation**: Plugin scanning requires absolute paths; symlinks are rejected. Executing untrusted plugin binaries during discovery must run in the bounded `plugin_scan_worker` child process—never load plugin entrypoints directly in the main app process.
- **Audio Thread Safety**: Real-time plugin audio processing must avoid heap allocation and mutex locks. If non-RT control locks a plugin mutex, the audio thread bypasses it rather than blocking.
- **Retirement Queue**: Destroyed plugin runtimes are queued in a retirement structure and released from a control-path sweep onto the host's UI thread—never drop plugin runtimes on the audio thread.
- **Thread-affine lifecycle calls**: A format's own threading rules bind the host. `setProcessing` is the sole VST3 lifecycle call the audio thread may make, and every other one — `setActive`, `setupProcessing`, `initialize`, `terminate` — is made from the control path under the runtime owner's exclusive access seam, which is what excludes a concurrent `process`. "Control path" is not "UI thread": this crate has no UI thread of its own. A restart a plugin asks for — a latency change, a bus or reload restart — reactivates the plugin, which both formats bind to the host's main thread, so the embedding host holds the control gate on its own thread, carries the restart to its UI thread, and claims the exclusive access seam only once the restart has landed there, never across the wait for that thread (`sourdaw-native`'s `host/latency_watcher.rs` and `host/plugin_host_requests.rs`), and refuses it when no UI thread is registered. Instantiation and teardown — VST3 module entry and exit, factory use, component and controller creation, `initialize` and `terminate`; CLAP `plugin.init` and `destroy`, with each format's activation on either side — happen inside a wrapper's construction and drop, and both formats bind them to the host's main thread, so the embedding host constructs and drops every wrapper on its UI thread (`sourdaw-native`'s `host/ui_thread.rs`). Constructing or dropping one on any other thread of the application process is a contract violation that a Qt-based plugin turns into a crash. Both formats route through the shared `ProcessingGate` rather than a private state machine.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm cargo:test --package daw-plugin-host <filter>
```
