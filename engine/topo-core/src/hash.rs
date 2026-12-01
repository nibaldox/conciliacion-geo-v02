//! Huella SHA-256 incremental: envoltura fina del crate `sha2` (sin SHA-256 propio).

use sha2::{Digest, Sha256};

/// Hasher SHA-256 incremental. La huella es idéntica a `sha256sum archivo`.
#[derive(Default)]
pub struct Sha256Stream {
    inner: Sha256,
}

impl Sha256Stream {
    pub fn new() -> Self {
        Self { inner: Sha256::new() }
    }

    /// Incorpora el siguiente trozo de bytes (cualquier tamaño, incluido vacío).
    pub fn update(&mut self, bytes: &[u8]) {
        self.inner.update(bytes);
    }

    /// Cierra el cálculo y devuelve los 64 caracteres hexadecimales en minúscula.
    pub fn finalize_hex(self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let digest = self.inner.finalize();
        let mut out = String::with_capacity(64);
        for b in digest.iter() {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_of(chunks: &[&[u8]]) -> String {
        let mut h = Sha256Stream::new();
        for c in chunks {
            h.update(c);
        }
        h.finalize_hex()
    }

    #[test]
    fn nist_empty() {
        assert_eq!(
            hex_of(&[b""]),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn nist_abc() {
        assert_eq!(
            hex_of(&[b"abc"]),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn nist_million_a() {
        let block = [b'a'; 1000];
        let mut h = Sha256Stream::new();
        for _ in 0..1000 {
            h.update(&block);
        }
        assert_eq!(
            h.finalize_hex(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn irregular_chunks_match_single_pass() {
        // 5 MB pseudoaleatorios deterministas (LCG), troceados de forma irregular.
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let data: Vec<u8> = (0..5_000_000)
            .map(|_| {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                (state >> 56) as u8
            })
            .collect();
        let single = hex_of(&[&data]);
        let sizes = [1usize, 63, 64, 65, 4095, 4096, 100_003, 777_777, 1];
        let mut h = Sha256Stream::new();
        let (mut pos, mut i) = (0usize, 0usize);
        while pos < data.len() {
            let n = sizes[i % sizes.len()].min(data.len() - pos);
            h.update(&data[pos..pos + n]);
            pos += n;
            i += 1;
        }
        assert_eq!(h.finalize_hex(), single);
        assert_eq!(single.len(), 64);
    }
}
