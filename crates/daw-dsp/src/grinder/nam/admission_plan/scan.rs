//! Bounded JSON scan and scanned-model validation for NAM admission.

use super::plan::NativeNamPlan;
use super::{bounded, refuse, NamAdmissionError, MIB};
use serde_json::Value;

const MAX_WEIGHTS: usize = 65_536;

pub(super) fn dimension(
    config: &Value,
    key: &'static str,
    max: u64,
) -> Result<u64, NamAdmissionError> {
    bounded(
        config
            .get(key)
            .and_then(Value::as_u64)
            .ok_or_else(|| refuse(key))?,
        max,
        key,
    )
}
pub(super) fn optional_dimension(
    config: &Value,
    key: &'static str,
    default: u64,
    max: u64,
) -> Result<u64, NamAdmissionError> {
    match config.get(key) {
        None => Ok(default),
        Some(_) => dimension(config, key, max),
    }
}
pub(super) fn boolean(
    config: &Value,
    key: &'static str,
    default: Option<bool>,
) -> Result<bool, NamAdmissionError> {
    match config.get(key) {
        Some(value) => value.as_bool().ok_or_else(|| refuse(key)),
        None => default.ok_or_else(|| refuse(key)),
    }
}
pub(super) fn list<'a>(
    config: &'a Value,
    key: &'static str,
    max: usize,
) -> Result<&'a [Value], NamAdmissionError> {
    let values = config
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| refuse(key))?;
    if values.is_empty() || values.len() > max {
        return Err(refuse(key));
    }
    Ok(values)
}
pub(super) fn list_dimension(value: &Value, ceiling: u64) -> Result<u64, NamAdmissionError> {
    bounded(
        value.as_u64().ok_or_else(|| refuse("integer dimension"))?,
        ceiling,
        "integer dimension",
    )
}

/// A no-allocation first pass. Keys are literal ASCII (escaped keys are an
/// explicitly unsupported native subset); duplicate semantic keys cannot hide
/// behind serde's last-key-wins map. Root weights never become a Value here.
pub(in crate::grinder::nam) struct Scan<'a> {
    text: &'a str,
    at: usize,
    pub(super) nodes: usize,
    keys: [(usize, usize); 4096],
    key_count: usize,
    pub(super) weights: usize,
    pub(super) weight_span: Option<(usize, usize)>,
    config: Option<(usize, usize)>,
    architecture: Option<(usize, usize)>,
    /// Read only by native admission's capture-rate check.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(in crate::grinder::nam) rate: Option<(usize, usize)>,
    version: Option<(usize, usize)>,
    metadata: usize,
}
impl<'a> Scan<'a> {
    pub(in crate::grinder::nam) fn new(text: &'a str) -> Self {
        Self {
            text,
            at: 0,
            nodes: 1,
            keys: [(0, 0); 4096],
            key_count: 0,
            weights: 0,
            weight_span: None,
            config: None,
            architecture: None,
            rate: None,
            version: None,
            metadata: 0,
        }
    }
    fn whitespace(&mut self) {
        while self
            .text
            .as_bytes()
            .get(self.at)
            .is_some_and(u8::is_ascii_whitespace)
        {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> Result<(), NamAdmissionError> {
        self.whitespace();
        if self.text.as_bytes().get(self.at) != Some(&byte) {
            return Err(refuse("JSON syntax"));
        }
        self.at += 1;
        Ok(())
    }
    fn string(&mut self, key: bool) -> Result<(usize, usize), NamAdmissionError> {
        self.eat(b'"')?;
        let start = self.at;
        let mut escaped = false;
        loop {
            let byte = *self
                .text
                .as_bytes()
                .get(self.at)
                .ok_or_else(|| refuse("unterminated string"))?;
            if byte < 0x20 || self.at - start > 4096 {
                return Err(refuse("string limit"));
            }
            if !escaped && byte == b'"' {
                let end = self.at;
                self.at += 1;
                return Ok((start, end));
            }
            if !escaped && byte == b'\\' {
                if key {
                    return Err(refuse("escaped JSON keys are unsupported"));
                }
                escaped = true;
            } else {
                escaped = false;
            }
            self.at += 1;
        }
    }
    fn number(&mut self) -> Result<(), NamAdmissionError> {
        self.whitespace();
        let start = self.at;
        while self
            .text
            .as_bytes()
            .get(self.at)
            .is_some_and(|c| matches!(c, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E'))
        {
            self.at += 1;
        }
        if self.at == start || self.at - start > 64 {
            return Err(refuse("numeric token limit"));
        }
        let value: f32 = self.text[start..self.at]
            .parse()
            .map_err(|_| refuse("numeric token"))?;
        if !value.is_finite() {
            return Err(refuse("non-finite number"));
        }
        Ok(())
    }
    fn value(&mut self, depth: usize) -> Result<(), NamAdmissionError> {
        if depth > 32 || self.nodes >= 4096 {
            return Err(refuse("JSON depth/node limit"));
        }
        self.nodes += 1;
        self.whitespace();
        match self.text.as_bytes().get(self.at).copied() {
            Some(b'{') => self.object(depth),
            Some(b'[') => {
                self.at += 1;
                self.whitespace();
                if self.text.as_bytes().get(self.at) == Some(&b']') {
                    self.at += 1;
                    return Ok(());
                }
                loop {
                    self.value(depth + 1)?;
                    self.whitespace();
                    if self.text.as_bytes().get(self.at) == Some(&b']') {
                        self.at += 1;
                        break;
                    }
                    self.eat(b',')?;
                }
                Ok(())
            }
            Some(b'"') => {
                self.string(false)?;
                Ok(())
            }
            Some(b't') if self.text[self.at..].starts_with("true") => {
                self.at += 4;
                Ok(())
            }
            Some(b'f') if self.text[self.at..].starts_with("false") => {
                self.at += 5;
                Ok(())
            }
            Some(b'n') if self.text[self.at..].starts_with("null") => {
                self.at += 4;
                Ok(())
            }
            _ => self.number(),
        }
    }
    pub(in crate::grinder::nam) fn object(
        &mut self,
        depth: usize,
    ) -> Result<(), NamAdmissionError> {
        self.eat(b'{')?;
        let base = self.key_count;
        self.whitespace();
        if self.text.as_bytes().get(self.at) == Some(&b'}') {
            self.at += 1;
            return Ok(());
        }
        loop {
            let key = self.string(true)?;
            if self.key_count == self.keys.len()
                || self.keys[base..self.key_count]
                    .iter()
                    .any(|span| self.text[span.0..span.1] == self.text[key.0..key.1])
            {
                return Err(refuse("duplicate key/key limit"));
            }
            self.keys[self.key_count] = key;
            self.key_count += 1;
            self.eat(b':')?;
            self.whitespace();
            let start = self.at;
            let text = self.text;
            let name = &text[key.0..key.1];
            if depth == 0 && name == "weights" {
                self.nodes += 1;
                if self.nodes > 4096 {
                    return Err(refuse("JSON node limit"));
                }
                self.eat(b'[')?;
                self.whitespace();
                if self.text.as_bytes().get(self.at) != Some(&b']') {
                    loop {
                        self.number()?;
                        self.weights += 1;
                        if self.weights > MAX_WEIGHTS {
                            return Err(refuse("weight limit"));
                        }
                        self.whitespace();
                        if self.text.as_bytes().get(self.at) == Some(&b']') {
                            break;
                        }
                        self.eat(b',')?;
                    }
                }
                self.eat(b']')?;
                self.weight_span = Some((start, self.at));
            } else {
                self.value(depth + 1)?;
            }
            if depth == 0 {
                let span = Some((start, self.at));
                match name {
                    "config" => self.config = span,
                    "architecture" => self.architecture = span,
                    "sample_rate" => self.rate = span,
                    "version" => self.version = span,
                    "weights" => (),
                    _ => self.metadata += self.at - key.0 + 2,
                }
            }
            self.whitespace();
            if self.text.as_bytes().get(self.at) == Some(&b'}') {
                self.at += 1;
                break;
            }
            self.eat(b',')?;
        }
        self.key_count = base;
        Ok(())
    }
    pub(in crate::grinder::nam) fn field(
        &self,
        span: Option<(usize, usize)>,
    ) -> Result<&'a str, NamAdmissionError> {
        let (start, end) = span.ok_or_else(|| refuse("required NAM field"))?;
        Ok(&self.text[start..end])
    }
}

/// The scanned document both doors plan from: the bounded pass over the whole
/// text, the config text, the architecture and a verified version.
pub(in crate::grinder::nam) struct ScannedModel<'a> {
    pub(in crate::grinder::nam) scan: Scan<'a>,
    pub(super) config_text: &'a str,
    pub(in crate::grinder::nam) architecture: String,
}
impl<'a> ScannedModel<'a> {
    pub(in crate::grinder::nam) fn read(text: &'a str) -> Result<Self, NamAdmissionError> {
        let mut scan = Scan::new(text);
        scan.object(0)?;
        scan.whitespace();
        if scan.at != text.len() || scan.metadata > 65_536 {
            return Err(refuse("JSON/metadata limit"));
        }
        let config_text = scan.field(scan.config)?;
        if config_text.len() > 16_384 {
            return Err(refuse("config byte limit"));
        }
        let architecture: String = serde_json::from_str(scan.field(scan.architecture)?)
            .map_err(|_| refuse("architecture"))?;
        if let Some(span) = scan.version {
            let version: String =
                serde_json::from_str(scan.field(Some(span))?).map_err(|_| refuse("version"))?;
            super::super::verify_version(&version).map_err(NamAdmissionError::model)?;
        }
        Ok(Self {
            scan,
            config_text,
            architecture,
        })
    }
}

/// Run the shared admission over a WaveNet document before the parser builds
/// any of it: the structural plan, the exact weight count, and the state,
/// resident, prewarm and transient memory envelope. The per-sample work
/// ceilings stay native-only.
pub(in crate::grinder::nam) fn admit_wavenet(text: &str) -> Result<(), NamAdmissionError> {
    if text.len() > MIB as usize {
        return Err(refuse("model byte limit"));
    }
    let model = ScannedModel::read(text)?;
    if model.architecture != "WaveNet" {
        return Err(refuse("architecture"));
    }
    NativeNamPlan::shared(&model, 0)?.transient(&model, text)
}
