use super::super::push::{
    is_push2_display_payload_size, is_push2_live_port, is_push2_usb_device, is_push3_user_port,
    run_push_transport_task, unique_push_port_index, PushTransportError,
};

#[test]
fn push2_transport_boundary_selects_only_live_ports_and_exact_usb_identity() {
    assert!(is_push2_live_port("Ableton Push 2 Live Port"));
    assert!(is_push2_live_port("Ableton Push 2"));
    assert!(!is_push2_live_port("Ableton Push 2 User Port"));
    assert!(!is_push2_live_port("Ableton Push 3 Live Port"));
    assert!(is_push3_user_port("Ableton Push 3 User Port"));
    assert!(!is_push3_user_port("Ableton Push 3 Live Port"));

    assert!(is_push2_usb_device(0x2982, 0x1967));
    assert!(!is_push2_usb_device(0x2982, 0x1968));
    assert!(!is_push2_usb_device(0x1234, 0x1967));

    let unique = vec![
        "Other Controller".to_owned(),
        "Ableton Push 2 Live Port".to_owned(),
    ];
    assert_eq!(unique_push_port_index(&unique, "push2").unwrap(), 1);
    let ambiguous = vec![
        "Ableton Push 2 Live Port".to_owned(),
        "Ableton Push 2".to_owned(),
    ];
    let error = unique_push_port_index(&ambiguous, "push2").unwrap_err();
    assert!(matches!(error, PushTransportError::MultiplePorts { .. }));
    assert_eq!(
        error.to_string(),
        "Multiple Ableton push2 MIDI ports were found; connect one device"
    );
    let error = unique_push_port_index(&["Other Controller".to_owned()], "push2").unwrap_err();
    assert!(matches!(error, PushTransportError::PortNotFound { .. }));
    assert_eq!(error.to_string(), "Ableton push2 MIDI port was not found");
}

#[test]
fn push2_display_boundary_accepts_only_protocol_frame_chunks() {
    assert!(is_push2_display_payload_size(16));
    assert!(is_push2_display_payload_size(160 * 2_048));
    assert!(!is_push2_display_payload_size(0));
    assert!(!is_push2_display_payload_size(17));
    assert!(!is_push2_display_payload_size(160 * 2_048 + 1));
}

#[test]
fn push_transport_tasks_leave_the_calling_thread() {
    let caller = std::thread::current().id();
    let worker =
        crate::block_on_test(run_push_transport_task(|| std::thread::current().id())).unwrap();
    assert_ne!(worker, caller);
}
