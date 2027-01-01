//! Declared audio ports, buffers, auxiliary outputs and analyzers.

use super::support::*;
use super::*;

// ── Audio buffers follow the plugin's declared ports ──────────────────
//
// CLAP's process contract: the buffers "must have the same count as
// specified by clap_plugin_audio_ports->count(). The index maps to
// clap_plugin_audio_ports->get()." These tests are what fails if the host
// goes back to handing every plugin one hardcoded stereo pair.

#[test]
fn a_mono_plugin_receives_one_channel_and_sounds_from_the_middle() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[1], &[1]).expect("mono layout builds");
    let mut wrapper = stub_wrapper_over(layout, buffer_capturing_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.25, 0.5);

    let captured = captured_buffers();
    assert_eq!(
        (captured.input_count, captured.output_count),
        (1, 1),
        "one declared port per direction is one buffer per direction"
    );
    assert_eq!(captured.first_input_channels, 1);
    assert_eq!(
        captured.first_output_channels, 1,
        "a mono port is handed one channel, not the engine's stereo pair"
    );
    assert_eq!(
        (left, right),
        (1.0, 1.0),
        "a mono plugin on a stereo bus is duplicated to both channels, not silent on the right"
    );
}

#[test]
fn each_declared_port_gets_its_own_buffer_and_channel_count() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    // A stereo main input plus a mono sidechain in; a stereo pair out.
    let layout = AudioBusLayout::declared(&[2, 1], &[2]).expect("layout builds");
    let mut wrapper = stub_wrapper_over(layout, buffer_capturing_plugin_ptr());

    process_stereo_block(&mut wrapper, 0.1, 0.2);

    let captured = captured_buffers();
    assert_eq!(captured.input_count, 2, "two declared input ports");
    assert_eq!(
        captured.first_input_channels, 2,
        "the main input port keeps its two channels"
    );
    assert_eq!(
        captured.second_input_channels, 1,
        "the sidechain port is its own buffer with its own channel count"
    );
    assert_eq!(captured.output_count, 1);
}

#[test]
fn a_plugin_with_no_audio_ports_processes_no_audio_and_passes_the_block_through() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let mut wrapper = stub_wrapper_over(AudioBusLayout::portless(), buffer_capturing_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.25, 0.5);

    let captured = captured_buffers();
    assert_eq!(
        (captured.input_count, captured.output_count),
        (0, 0),
        "a plugin without clap.audio-ports has no audio ports to be handed"
    );
    assert_eq!(
        (left, right),
        (0.25, 0.5),
        "a note effect's slot passes audio through instead of muting the track"
    );
}

// ── Auxiliary output ports never reach the stereo main return ─────────
//
// The return is the MAIN output port alone. This stub writes port `p`'s
// channel `c` with the constant `(p + 1) * 10 + c`, so a scratch channel
// that leaks into the return shows up as a number the main port never
// produced — the issue's own oracle (main=.25, aux=.75) with clearer
// figures.

/// The issue's own oracle: a mono main plus a mono auxiliary. The mono
/// main is duplicated to both audible channels, and the auxiliary's
/// signal — the right channel of this return, before the fix — is heard
/// nowhere.
#[test]
fn a_mono_auxiliary_output_is_kept_out_of_the_stereo_main_return() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[1], &[1, 1]).expect("[1, 1] layout builds");
    let mut wrapper = stub_wrapper_over(layout, port_distinct_output_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.0, 0.0);

    assert_eq!(
        (left, right),
        (10.0, 10.0),
        "the main port's mono channel is duplicated to the return; the auxiliary's \
             signal (11.0) is heard nowhere"
    );
}

/// A wider auxiliary behind a mono main changes nothing: the copied width
/// follows the main port, not the total declared channel count.
#[test]
fn a_stereo_auxiliary_output_is_kept_out_of_the_stereo_main_return() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[1], &[1, 2]).expect("[1, 2] layout builds");
    let mut wrapper = stub_wrapper_over(layout, port_distinct_output_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.0, 0.0);

    assert_eq!(
        (left, right),
        (10.0, 10.0),
        "the main port's mono channel fills the return; the auxiliary's 11.0 and 12.0 \
             are heard nowhere"
    );
}

/// A stereo main port keeps both of its channels: the main-port width is
/// what is copied, and an auxiliary behind a full-width main is invisible
/// to a return that was already reading main channels only.
#[test]
fn a_stereo_main_port_before_an_auxiliary_still_returns_both_channels() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[1], &[2, 1]).expect("[2, 1] layout builds");
    let mut wrapper = stub_wrapper_over(layout, port_distinct_output_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.0, 0.0);

    assert_eq!(
        (left, right),
        (10.0, 11.0),
        "both main-port channels are returned; the auxiliary's 12.0 is heard nowhere"
    );
}

// ── Input-only analyzers pass the dry block through ────────────────────
//
// A plugin with audio inputs and zero audio outputs — a spectrum analyzer,
// a loudness meter — is not the portless note effect: it has an input port
// to be fed every block, and its slot must still carry the dry signal.
// `HostedPluginSlot` hands the wrapper its zeroed scratch and copies
// whatever the wrapper leaves there back over the track, so a wrapper that
// leaves the caller's buffers alone mutes the input.

#[test]
fn an_input_only_analyzer_sees_the_block_on_its_input_port_and_the_dry_audio_survives() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    *INSPECTED_SAW.lock().unwrap() = None;
    INSPECTED_PROCESS_CALLS.store(0, Ordering::Relaxed);
    let layout = AudioBusLayout::declared(&[2], &[]).expect("analyzer layout builds");
    let mut wrapper = stub_wrapper_over(layout, signal_inspecting_plugin_ptr());

    // The output arrays start zeroed, exactly like the slot's out_l/out_r
    // scratch that gets copied back over the engine's channels.
    let (left, right) = process_stereo_block(&mut wrapper, 0.25, 0.5);

    let captured = captured_buffers();
    assert_eq!(
            (captured.input_count, captured.output_count),
            (1, 0),
            "the analyzer has its declared input port handed to it — not the portless note-effect shape"
        );
    assert_eq!(INSPECTED_PROCESS_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(
        INSPECTED_SAW.lock().unwrap().unwrap(),
        (0.25, 0.5),
        "the analyzer receives the dry signal on its input port every process call"
    );
    assert_eq!(
        (left, right),
        (0.25, 0.5),
        "the dry audio survives the slot instead of being muted by its zeroed scratch"
    );
}

#[test]
fn a_zero_input_generator_yields_only_its_own_output_never_the_dry_input() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    *INSPECTED_SAW.lock().unwrap() = None;
    INSPECTED_PROCESS_CALLS.store(0, Ordering::Relaxed);
    let layout = AudioBusLayout::declared(&[], &[2]).expect("generator layout builds");
    let mut wrapper = stub_wrapper_over(layout, signal_inspecting_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.25, 0.5);

    let captured = captured_buffers();
    assert_eq!(
        (captured.input_count, captured.output_count),
        (0, 1),
        "the generator is handed its output port and no input buffer"
    );
    assert_eq!(INSPECTED_PROCESS_CALLS.load(Ordering::Relaxed), 1);
    assert!(
        INSPECTED_SAW.lock().unwrap().is_none(),
        "no input port exists to inspect"
    );
    assert_eq!(
        (left, right),
        (0.0, 0.0),
        "a generator that writes nothing stays silent — the fed input must not pass through it"
    );
}

#[test]
fn a_stereo_declaration_keeps_behaving_as_it_always_did() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[2], &[2]).expect("stereo layout builds");
    let mut wrapper = stub_wrapper_over(layout, buffer_capturing_plugin_ptr());

    let (left, right) = process_stereo_block(&mut wrapper, 0.0, 0.0);

    let captured = captured_buffers();
    assert_eq!(
        (captured.input_count, captured.output_count),
        (1, 1),
        "the common case — one stereo port per direction — is unchanged"
    );
    assert_eq!(captured.first_input_channels, 2);
    assert_eq!(captured.first_output_channels, 2);
    assert_eq!(
        (left, right),
        (1.0, 2.0),
        "stereo output channels map onto the engine's left and right"
    );
}

#[test]
fn a_layout_refuses_portless_and_absurd_channel_declarations() {
    assert!(
        AudioBusLayout::declared(&[0], &[2]).is_err(),
        "a port declaring no channels cannot be fed"
    );
    assert!(
        AudioBusLayout::declared(&[2], &[MAX_RUNTIME_AUDIO_CHANNELS + 1]).is_err(),
        "a channel count past the runtime bound is a memory refusal, not an allocation"
    );
}

/// The load-time half of the fix: the layout the wrapper processes with is
/// the one the plugin declared through `clap.audio-ports`, read before
/// activation where CLAP says the port list is readable. A hardcoded
/// stereo pair cannot produce this fixture's asymmetric answer.
#[test]
fn the_layout_comes_from_the_plugins_own_port_list() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();

    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(audio_ports_get_extension);

    // SAFETY: a stack stub whose only callback is the sound `get_extension` above.
    let layout = unsafe { ClapWrapper::read_audio_bus_layout(&plugin) }
        .expect("a plugin describing its ports loads");

    let input_channels: Vec<u32> = layout
        .input_buffers
        .iter()
        .map(|buffer| buffer.channel_count)
        .collect();
    let output_channels: Vec<u32> = layout
        .output_buffers
        .iter()
        .map(|buffer| buffer.channel_count)
        .collect();
    assert_eq!(
        (input_channels.as_slice(), output_channels.as_slice()),
        ([2, 1].as_slice(), [1, 2, 1].as_slice()),
        "stereo main plus mono sidechain in, with separate mono and stereo outputs"
    );

    // And a plugin that does not implement the extension is portless, which
    // is the spec's rule, not a default.
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut bare: clap_plugin = unsafe { mem::zeroed() };
    bare.get_extension = Some(stub_get_extension);
    // SAFETY: a stack stub whose only callback is the sound `get_extension` above.
    let portless = unsafe { ClapWrapper::read_audio_bus_layout(&bare) }
        .expect("a plugin without audio-ports loads");
    assert!(portless.input_buffers.is_empty() && portless.output_buffers.is_empty());
    assert!(portless.ports.is_empty());
}

/// The wiring half: a wrapper built by the real load path carries the
/// declared layout into its buffer tables. Reverting the load to a
/// hardcoded stereo pair fails here even though the reader itself is
/// correct.
#[test]
fn a_loaded_wrapper_processes_with_the_layout_the_plugin_declared() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();

    unsafe extern "C" fn port_declaring_plugin_init(_plugin: *const clap_plugin) -> bool {
        true
    }

    unsafe extern "C" fn port_declaring_plugin_destroy(plugin: *const clap_plugin) {
        // SAFETY: `plugin` came from `Box::into_raw` in `port_declaring_create_plugin`,
        // and the host calls `destroy` once per instance.
        drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
    }

    unsafe extern "C" fn port_declaring_create_plugin(
        _factory: *const clap_plugin_factory,
        _host: *const clap_host,
        plugin_id: *const i8,
    ) -> *const clap_plugin {
        // SAFETY: the host passes its NUL-terminated descriptor ID.
        let malformed = unsafe { CStr::from_ptr(plugin_id) } == c"org.sourdaw.test.malformed-ports";
        Box::into_raw(Box::new(clap_plugin {
            desc: ptr::null(),
            plugin_data: ptr::null_mut(),
            init: Some(port_declaring_plugin_init),
            destroy: Some(port_declaring_plugin_destroy),
            activate: Some(stub_activate),
            deactivate: Some(stub_deactivate),
            start_processing: Some(stub_start_processing),
            stop_processing: Some(stub_stop_processing),
            reset: None,
            process: Some(stub_process_input_sampling),
            get_extension: Some(if malformed {
                malformed_audio_ports_get_extension
            } else {
                audio_ports_get_extension
            }),
            on_main_thread: None,
        }))
    }

    static PORT_DECLARING_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: None,
        get_plugin_descriptor: None,
        create_plugin: Some(port_declaring_create_plugin),
    };

    unsafe extern "C" fn port_declaring_get_factory(_factory_id: *const i8) -> *const c_void {
        &raw const PORT_DECLARING_FACTORY as *const c_void
    }

    static PORT_DECLARING_ENTRY: clap_plugin_entry = clap_plugin_entry {
        clap_version: CLAP_VERSION,
        init: None,
        deinit: None,
        get_factory: Some(port_declaring_get_factory),
    };

    let load = |descriptor| {
        // SAFETY: a static fake entry with no `init` to have run, live for the process.
        unsafe {
            ClapWrapper::load_initialized_entry(
                &raw const PORT_DECLARING_ENTRY,
                descriptor,
                48_000.0,
                ProcessMode::Realtime,
            )
        }
        .expect("a plugin describing its ports loads")
    };
    let mut wrapper = load("org.sourdaw.test.port-declaring");

    use crate::traits::{
        AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortRole,
    };

    let stereo = process_stereo_block(&mut wrapper, 0.75, -0.25);

    assert_eq!(
        stereo,
        (10.0, 10.0),
        "only the mono main reaches the return"
    );
    assert_eq!(*SAMPLED_INPUT_CHANNELS.lock().unwrap(), [0.75, -0.25, 0.0]);
    let captured = captured_buffers();
    assert_eq!((captured.input_count, captured.output_count), (2, 3));
    assert_eq!(
        (
            captured.first_input_channels,
            captured.second_input_channels
        ),
        (2, 1)
    );
    assert_eq!(captured.first_output_channels, 1);

    let ports = wrapper.audio_ports().expect("active CLAP port layout");
    let actual: Vec<_> = ports
        .iter()
        .take(3)
        .map(|port| {
            let identity = port.availability.as_ref().expect("fixture port is usable");
            (
                port.direction,
                port.role.unwrap(),
                port.name.as_deref().unwrap(),
                port.channels.unwrap(),
                identity.clone(),
                port.connection,
            )
        })
        .collect();
    use AudioPortConnection::{Disconnected, LegacyProgramme, Programme};
    use AudioPortDirection::{Input, Output};
    use AudioPortRole::{Auxiliary, Main};
    assert_eq!(
        actual,
        [
            (
                Input,
                Main,
                "Main In",
                2,
                AudioPortIdentity::Clap(91),
                Programme
            ),
            (
                Input,
                Auxiliary,
                "Detector",
                1,
                AudioPortIdentity::Clap(42),
                Disconnected
            ),
            (
                Output,
                Main,
                "Main Out",
                1,
                AudioPortIdentity::Clap(91),
                Programme
            ),
        ]
    );

    assert_eq!(ports.len(), 5);
    for auxiliary in &ports[3..] {
        assert_eq!(auxiliary.direction, Output);
        assert_eq!(auxiliary.role, Some(Auxiliary));
        assert_eq!(auxiliary.connection, Disconnected);
        assert_eq!(
            auxiliary.availability,
            Err(AudioPortUnavailable::AmbiguousIdentity)
        );
    }

    let mut legacy = load("org.sourdaw.test.malformed-ports");
    let ports = legacy.audio_ports().expect("legacy CLAP port layout");
    assert_eq!(ports[0].connection, LegacyProgramme);
    assert_eq!(
        ports[0].availability,
        Err(AudioPortUnavailable::UnsupportedLayout)
    );
    assert_eq!(ports[1].role, Some(Main));
    assert_eq!(ports[1].connection, Disconnected);
    assert_eq!(ports[2].role, Some(Auxiliary));
    assert_eq!(ports[2].connection, LegacyProgramme);
    assert_eq!(process_stereo_block(&mut legacy, -0.5, 0.25), (10.0, 10.0));
    assert_eq!(*SAMPLED_INPUT_CHANNELS.lock().unwrap(), [-0.5, 0.25, 0.0]);
}

// ── Sidechain input ports get silence, not leftover engine channels ───

/// A `[1, 1]` compressor — mono main, mono sidechain — must see the
/// engine's left on its main port and silence on the sidechain. The old
/// positional mapping wired the engine's right channel into the sidechain
/// detector: the compressor ducked against the very signal it was
/// processing.
#[test]
fn a_sidechain_input_port_receives_silence_not_the_engines_right_channel() {
    let _guard = BUFFER_TEST_LOCK.lock().unwrap();
    let layout = AudioBusLayout::declared(&[1, 1], &[1]).expect("layout builds");
    let mut wrapper = stub_wrapper_over(layout, input_sampling_plugin_ptr());

    process_stereo_block(&mut wrapper, 0.7, 0.9);

    let sampled = SAMPLED_INPUT_CHANNELS.lock().unwrap().clone();
    assert_eq!(
        sampled,
        vec![0.7, 0.0],
        "main port carries the engine's left; the unconnected sidechain port stays silent"
    );
}
