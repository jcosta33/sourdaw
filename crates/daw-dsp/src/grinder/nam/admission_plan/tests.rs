//! Admission error display tests.

use super::*;
use serde_json::Value;

#[test]
fn admission_errors_print_the_refusal_text_the_host_receives() {
    let serde_detail = serde_json::from_str::<Value>("{").unwrap_err().to_string();
    for (error, message) in [
        (
            refuse("charge overflow"),
            "Native NAM refused: charge overflow".to_string(),
        ),
        (
            NamAdmissionError::PreparationActive,
            "Native NAM refused: preparation already active".to_string(),
        ),
        (
            NamAdmissionError::Superseded,
            "Native NAM refused: superseded preparation".to_string(),
        ),
        (
            NamAdmissionError::ConfigJson(serde_detail.clone()),
            format!("Native NAM refused: {serde_detail}"),
        ),
        (
            NamAdmissionError::model(NamModelError::UnsupportedVersion("0.4.9".into())),
            "Native NAM refused: unsupported NAM file version \"0.4.9\" (supported: 0.5.0 through 0.7.x)"
                .to_string(),
        ),
    ] {
        assert_eq!(error.to_string(), message);
    }
    assert_eq!(
        NamModelError::Refused(refuse("exact weight count")).to_string(),
        "invalid NAM model config: Native NAM refused: exact weight count"
    );
}
