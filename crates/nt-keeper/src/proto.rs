//! Wire framing shared by client and daemon (see the protocol notes in main.rs).
//!
//! Every message is `[type: u8][len: u32 big-endian][payload: len bytes]`.

pub const HELLO: u8 = b'H'; // c→d  cols:u16 rows:u16 — attach as a terminal client
pub const DATA: u8 = b'D'; // c→d  keyboard input bytes
pub const WINSIZE: u8 = b'W'; // c→d  cols:u16 rows:u16
pub const DETACH: u8 = b'X'; // c→d  (empty) client leaves, session keeps running
pub const QUERY: u8 = b'Q'; // c→d  (empty) daemon answers INFO and closes
pub const KILL: u8 = b'K'; // c→d  (empty) end the session
pub const OUTPUT: u8 = b'O'; // d→c  terminal output bytes
pub const EXIT: u8 = b'E'; // d→c  status:i32 (-1 = unknown); daemon closes after it
pub const INFO: u8 = b'I'; // d→c  JSON object describing the session
pub const PEEK: u8 = b'P'; // c→d  lines:u16 — daemon answers TEXT and closes (no attach, no resize)
pub const RENAME: u8 = b'R'; // c→d  new name (UTF-8) — daemon answers INFO (done) or FAIL, then closes
pub const TEXT: u8 = b'T'; // d→c  plain text (the screen for PEEK)
pub const FAIL: u8 = b'F'; // d→c  error message; daemon closes after it

/// Largest accepted payload; anything bigger is a protocol error.
pub const MAX_FRAME: usize = 1 << 20;
/// Output is sent in pieces of at most this size.
pub const CHUNK: usize = 64 * 1024;

pub fn encode(t: u8, payload: &[u8], out: &mut Vec<u8>) {
    out.reserve(5 + payload.len());
    out.push(t);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
}

/// Encodes `data` as one or more OUTPUT frames of at most [`CHUNK`] bytes.
pub fn encode_output(data: &[u8], out: &mut Vec<u8>) {
    for c in data.chunks(CHUNK) {
        encode(OUTPUT, c, out);
    }
}

pub fn size_payload(cols: u16, rows: u16) -> [u8; 4] {
    let (c, r) = (cols.to_be_bytes(), rows.to_be_bytes());
    [c[0], c[1], r[0], r[1]]
}

pub fn parse_size(p: &[u8]) -> Option<(u16, u16)> {
    if p.len() != 4 {
        return None;
    }
    let (cols, rows) = (u16::from_be_bytes([p[0], p[1]]), u16::from_be_bytes([p[2], p[3]]));
    (cols > 0 && rows > 0).then_some((cols, rows))
}

#[derive(Debug, PartialEq, Eq)]
pub struct BadFrame;

/// Incremental frame reader: push bytes as they arrive, pull whole frames.
#[derive(Default)]
pub struct Decoder {
    buf: Vec<u8>,
    pos: usize,
}

impl Decoder {
    pub fn push(&mut self, bytes: &[u8]) {
        if self.pos > 0 && self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    pub fn next_frame(&mut self) -> Result<Option<(u8, Vec<u8>)>, BadFrame> {
        let avail = &self.buf[self.pos..];
        if avail.len() < 5 {
            self.compact();
            return Ok(None);
        }
        let len = u32::from_be_bytes([avail[1], avail[2], avail[3], avail[4]]) as usize;
        if len > MAX_FRAME {
            return Err(BadFrame);
        }
        if avail.len() < 5 + len {
            self.compact();
            return Ok(None);
        }
        let frame = (avail[0], avail[5..5 + len].to_vec());
        self.pos += 5 + len;
        Ok(Some(frame))
    }

    fn compact(&mut self) {
        if self.pos > 0 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_split_anywhere() {
        let mut wire = Vec::new();
        encode(HELLO, &size_payload(100, 30), &mut wire);
        encode(DATA, b"ls -l\r", &mut wire);
        encode(DETACH, b"", &mut wire);
        let big = vec![7u8; CHUNK * 2 + 5];
        encode_output(&big, &mut wire);
        // Feed one byte at a time: frames must come out whole and in order.
        let mut d = Decoder::default();
        let mut got = Vec::new();
        for b in &wire {
            d.push(std::slice::from_ref(b));
            while let Some(f) = d.next_frame().unwrap() {
                got.push(f);
            }
        }
        assert_eq!(got.len(), 6);
        assert_eq!(got[0].0, HELLO);
        assert_eq!(parse_size(&got[0].1), Some((100, 30)));
        assert_eq!(got[1], (DATA, b"ls -l\r".to_vec()));
        assert_eq!(got[2], (DETACH, vec![]));
        let out: Vec<u8> = got[3..].iter().flat_map(|(t, p)| {
            assert_eq!(*t, OUTPUT);
            assert!(p.len() <= CHUNK);
            p.clone()
        }).collect();
        assert_eq!(out, big);
    }

    #[test]
    fn rejects_oversized_and_bad_sizes() {
        let mut d = Decoder::default();
        let mut wire = vec![DATA];
        wire.extend_from_slice(&((MAX_FRAME as u32) + 1).to_be_bytes());
        d.push(&wire);
        assert_eq!(d.next_frame(), Err(BadFrame));
        assert_eq!(parse_size(&[0, 0, 0, 24]), None);
        assert_eq!(parse_size(&[0, 80]), None);
    }
}
