//! Lector JSON mínimo (sin dependencias) para el lote de secciones.
//!
//! Existe para mantener el `.wasm` ≤ 150 KB: `serde_json` suma ≈ 100 KB. Los números se leen con
//! `str::parse::<f64>`, que redondea correctamente (la misma regla que `JSON.parse`), de modo
//! que `dx`, `dy`, el origen y la ventana llegan al motor bit a bit.

use std::fmt;

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    Str(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(fields) => fields.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&Vec<Value>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pos: usize,
    what: &'static str,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (posición {})", self.what, self.pos)
    }
}

/// Profundidad máxima de anidamiento (el lote real tiene 3 niveles).
const MAX_DEPTH: usize = 16;

pub fn parse(text: &str) -> Result<Value, ParseError> {
    let mut p = Parser { s: text.as_bytes(), text, pos: 0 };
    let v = p.value(0)?;
    p.skip_ws();
    if p.pos != p.s.len() {
        return Err(p.err("texto sobrante tras el valor"));
    }
    Ok(v)
}

/// Agrega `s` entre comillas, con los escapes de JSON.
pub fn push_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

struct Parser<'a> {
    s: &'a [u8],
    text: &'a str,
    pos: usize,
}

impl Parser<'_> {
    fn err(&self, what: &'static str) -> ParseError {
        ParseError { pos: self.pos, what }
    }

    fn skip_ws(&mut self) {
        while matches!(self.s.get(self.pos), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn eat(&mut self, lit: &str, v: Value) -> Result<Value, ParseError> {
        if self.s[self.pos..].starts_with(lit.as_bytes()) {
            self.pos += lit.len();
            Ok(v)
        } else {
            Err(self.err("valor inesperado"))
        }
    }

    fn value(&mut self, depth: usize) -> Result<Value, ParseError> {
        if depth > MAX_DEPTH {
            return Err(self.err("anidamiento excesivo"));
        }
        self.skip_ws();
        match self.s.get(self.pos) {
            None => Err(self.err("fin de texto inesperado")),
            Some(b'n') => self.eat("null", Value::Null),
            Some(b't') => self.eat("true", Value::Bool(true)),
            Some(b'f') => self.eat("false", Value::Bool(false)),
            Some(b'"') => Ok(Value::Str(self.string()?)),
            Some(b'[') => {
                self.pos += 1;
                let mut items = Vec::new();
                self.skip_ws();
                if self.s.get(self.pos) == Some(&b']') {
                    self.pos += 1;
                    return Ok(Value::Array(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    self.skip_ws();
                    match self.s.get(self.pos) {
                        Some(b',') => self.pos += 1,
                        Some(b']') => {
                            self.pos += 1;
                            return Ok(Value::Array(items));
                        }
                        _ => return Err(self.err("se esperaba ',' o ']'")),
                    }
                }
            }
            Some(b'{') => {
                self.pos += 1;
                let mut fields = Vec::new();
                self.skip_ws();
                if self.s.get(self.pos) == Some(&b'}') {
                    self.pos += 1;
                    return Ok(Value::Object(fields));
                }
                loop {
                    self.skip_ws();
                    if self.s.get(self.pos) != Some(&b'"') {
                        return Err(self.err("se esperaba el nombre de un campo"));
                    }
                    let key = self.string()?;
                    self.skip_ws();
                    if self.s.get(self.pos) != Some(&b':') {
                        return Err(self.err("se esperaba ':'"));
                    }
                    self.pos += 1;
                    fields.push((key, self.value(depth + 1)?));
                    self.skip_ws();
                    match self.s.get(self.pos) {
                        Some(b',') => self.pos += 1,
                        Some(b'}') => {
                            self.pos += 1;
                            return Ok(Value::Object(fields));
                        }
                        _ => return Err(self.err("se esperaba ',' o '}'")),
                    }
                }
            }
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(_) => Err(self.err("valor inesperado")),
        }
    }

    fn number(&mut self) -> Result<Value, ParseError> {
        let start = self.pos;
        while matches!(self.s.get(self.pos), Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')) {
            self.pos += 1;
        }
        // Los separadores y dígitos son ASCII: el corte cae siempre en un límite de carácter.
        self.text[start..self.pos].parse::<f64>().map(Value::Number).map_err(|_| ParseError {
            pos: start,
            what: "número inválido",
        })
    }

    fn hex4(&mut self) -> Result<u32, ParseError> {
        let digits = self.s.get(self.pos..self.pos + 4).ok_or_else(|| self.err("escape \\u incompleto"))?;
        let mut v = 0u32;
        for &b in digits {
            let d = (b as char).to_digit(16).ok_or_else(|| self.err("escape \\u inválido"))?;
            v = v * 16 + d;
        }
        self.pos += 4;
        Ok(v)
    }

    fn string(&mut self) -> Result<String, ParseError> {
        self.pos += 1; // comilla de apertura
        let mut out = String::new();
        loop {
            let rest = &self.text[self.pos..];
            let c = rest.chars().next().ok_or_else(|| self.err("cadena sin cerrar"))?;
            self.pos += c.len_utf8();
            match c {
                '"' => return Ok(out),
                '\\' => {
                    let e = *self.s.get(self.pos).ok_or_else(|| self.err("escape incompleto"))?;
                    self.pos += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let mut cp = self.hex4()?;
                            if (0xD800..0xDC00).contains(&cp) {
                                if self.s.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                    return Err(self.err("sustituto UTF-16 sin pareja"));
                                }
                                self.pos += 2;
                                let lo = self.hex4()?;
                                if !(0xDC00..0xE000).contains(&lo) {
                                    return Err(self.err("sustituto UTF-16 sin pareja"));
                                }
                                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            }
                            out.push(char::from_u32(cp).ok_or_else(|| self.err("carácter inválido"))?);
                        }
                        _ => return Err(self.err("escape desconocido")),
                    }
                }
                c if (c as u32) < 0x20 => return Err(self.err("carácter de control en la cadena")),
                c => out.push(c),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_batch_shape() {
        let v = parse(r#" [ {"section_key":"ab","origin":[1.5,-2e3],"dx":0.0,"ok":true,"x":null} ] "#).unwrap();
        let item = &v.as_array().unwrap()[0];
        assert_eq!(item.get("section_key").and_then(Value::as_str), Some("ab"));
        assert_eq!(
            item.get("origin"),
            Some(&Value::Array(vec![Value::Number(1.5), Value::Number(-2000.0)]))
        );
        assert_eq!(item.get("x"), Some(&Value::Null));
        assert_eq!(item.get("ok"), Some(&Value::Bool(true)));
        assert!(item.get("nope").is_none());
    }

    #[test]
    fn numbers_are_correctly_rounded_like_json_parse() {
        // Casos donde un analizador impreciso falla en el último bit.
        for s in ["0.1", "93555.00000000001", "1.7976931348623157e308", "5e-324", "0.30000000000000004"] {
            let want: f64 = s.parse().unwrap();
            assert_eq!(parse(s).unwrap(), Value::Number(want));
        }
        assert_eq!(parse("1e999").unwrap(), Value::Number(f64::INFINITY));
    }

    #[test]
    fn strings_roundtrip_escapes() {
        let v = parse(r#""a\"b\\c\nd\u00e9\ud83d\ude00é""#).unwrap();
        assert_eq!(v, Value::Str("a\"b\\c\ndé😀é".to_string()));
        let mut out = String::new();
        push_string(&mut out, "a\"b\\c\nd\u{1}é");
        assert_eq!(out, r#""a\"b\\c\nd\u0001é""#);
        assert_eq!(parse(&out).unwrap(), Value::Str("a\"b\\c\nd\u{1}é".to_string()));
    }

    #[test]
    fn rejects_malformed_input() {
        for bad in ["", "[", "[1,]", "{\"a\"}", "{\"a\":1", "[1] x", "\"abc", "\"\\q\"", "nul", "[--1]", "\"\\ud83d\"", "\"\n\""] {
            assert!(parse(bad).is_err(), "{bad:?} debería fallar");
        }
        let deep = "[".repeat(40) + &"]".repeat(40);
        assert!(parse(&deep).is_err());
    }
}
