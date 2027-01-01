use super::super::messages::build_midi_message_payload;

#[test]
fn midi_event_source_boundary_admits_only_standard_messages() {
    let note_on = build_midi_message_payload("Controller", 42, &[0x90, 0, 255]).unwrap();
    assert_eq!(note_on.port, "Controller");
    assert_eq!(note_on.timestamp, 42);
    assert_eq!(note_on.data, vec![0x90, 0, 255]);

    let note_off = build_midi_message_payload("Controller", 43, &[0x80, 60]).unwrap();
    assert_eq!(note_off.data, vec![0x80, 60]);

    assert!(build_midi_message_payload("Controller", 44, &[0xf0, 1, 2, 0xf7]).is_none());
    assert!(build_midi_message_payload("Controller", 45, &[0x90]).is_none());
}
