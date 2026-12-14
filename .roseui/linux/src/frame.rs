//! ROSE FRAME v1 decoder for the Linux software framebuffer. Pure std.
pub const NO_STRING: u32 = 0xffff_ffff;
const MAGIC: u32 = 0x524f_5345;
const HEADER: usize = 32;
const OP_BYTES: usize = 40;

#[derive(Clone, Debug)]
pub struct Op {
    pub op: u8,
    pub flags: u8,
    pub node: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub color: u32,
    pub p0: f32,
    pub p1: f32,
    pub end_color: u32,
    pub text: u32,
}

#[derive(Clone, Debug)]
pub struct Frame {
    pub width: f32,
    pub height: f32,
    pub flags: u16,
    pub ops: Vec<Op>,
    pub strings: Vec<String>,
}

impl Frame {
    pub fn string(&self, index: u32) -> &str {
        if index == NO_STRING || index as usize >= self.strings.len() {
            ""
        } else {
            &self.strings[index as usize]
        }
    }
}

fn need(b: &[u8], off: usize, n: usize) -> Result<(), String> {
    match off.checked_add(n) {
        Some(end) if end <= b.len() => Ok(()),
        _ => Err(format!("ROSE: read of {} bytes at {} exceeds {} bytes", n, off, b.len())),
    }
}

pub fn u16le(b: &[u8], off: usize) -> Result<u16, String> {
    need(b, off, 2)?;
    Ok(u16::from_le_bytes([b[off], b[off + 1]]))
}

pub fn u32le(b: &[u8], off: usize) -> Result<u32, String> {
    need(b, off, 4)?;
    Ok(u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]))
}

/// IEEE-754 binary32 LE, bit-cast after the unsigned read.
pub fn f32le(b: &[u8], off: usize) -> Result<f32, String> {
    Ok(f32::from_bits(u32le(b, off)?))
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for ch in input.chars() {
        if ch == '=' {
            break;
        }
        let v: u32 = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => ch as u32 - 'a' as u32 + 26,
            '0'..='9' => ch as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            ' ' | '\n' | '\r' | '\t' => continue,
            _ => return Err(format!("ROSE: bad base64 character {:?}", ch)),
        };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn decode(b: &[u8]) -> Result<Frame, String> {
    if b.len() < HEADER {
        return Err("ROSE: header shorter than 32 bytes".to_string());
    }
    if u32le(b, 0)? != MAGIC {
        return Err("ROSE: bad magic".to_string());
    }
    if u16le(b, 4)? != 1 {
        return Err("ROSE: unsupported wire version".to_string());
    }
    let flags = u16le(b, 6)?;
    if (flags & !3u16) != 0 {
        return Err("ROSE: undefined header flags".to_string());
    }
    let width = f32le(b, 8)?;
    let height = f32le(b, 12)?;
    if !(width > 0.0) || !(height > 0.0) || !width.is_finite() || !height.is_finite() {
        return Err("ROSE: invalid viewport".to_string());
    }
    let op_count = u32le(b, 16)? as usize;
    let string_count = u32le(b, 20)? as usize;
    if u32le(b, 24)? != 0 || u32le(b, 28)? != 0 {
        return Err("ROSE: reserved header words must be zero".to_string());
    }
    let ops_end = HEADER
        .checked_add(op_count.checked_mul(OP_BYTES).ok_or("ROSE: op table overflow")?)
        .ok_or("ROSE: op table overflow")?;
    if ops_end > b.len() {
        return Err("ROSE: truncated op table".to_string());
    }
    let mut ops = Vec::with_capacity(op_count);
    for index in 0..op_count {
        let base = HEADER + index * OP_BYTES;
        let op = b[base];
        let op_flags = b[base + 1];
        if u16le(b, base + 2)? != 0 {
            return Err("ROSE: op reserved word must be zero".to_string());
        }
        // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
        if op < 1 {
            return Err(format!("ROSE: unknown op {}", op));
        }
        let text = u32le(b, base + 36)?;
        if text != NO_STRING && text as usize >= string_count {
            return Err("ROSE: string index out of range".to_string());
        }
        let p1bits = u32le(b, base + 32)?;
        ops.push(Op {
            op,
            flags: op_flags,
            node: u32le(b, base + 4)?,
            x: f32le(b, base + 8)?,
            y: f32le(b, base + 12)?,
            w: f32le(b, base + 16)?,
            h: f32le(b, base + 20)?,
            color: u32le(b, base + 24)?,
            p0: f32le(b, base + 28)?,
            p1: f32::from_bits(p1bits),
            end_color: if op == 8 { p1bits } else { 0 },
            text,
        });
    }
    let mut strings = Vec::with_capacity(string_count);
    let mut pos = ops_end;
    for _ in 0..string_count {
        need(b, pos, 4)?;
        let length = u32le(b, pos)? as usize;
        pos += 4;
        need(b, pos, length)?;
        let text = std::str::from_utf8(&b[pos..pos + length])
            .map_err(|e| format!("ROSE: invalid UTF-8 string: {}", e))?
            .to_string();
        strings.push(text);
        pos += length;
    }
    if pos != b.len() {
        return Err(format!("ROSE: trailing bytes (consumed {} of {})", pos, b.len()));
    }
    Ok(Frame { width, height, flags, ops, strings })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header() -> Vec<u8> {
        let mut b = vec![0u8; HEADER];
        b[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        b[4..6].copy_from_slice(&1u16.to_le_bytes());
        b[8..12].copy_from_slice(&320f32.to_le_bytes());
        b[12..16].copy_from_slice(&240f32.to_le_bytes());
        b
    }

    #[test]
    fn decodes_empty_frame() {
        let f = decode(&header()).unwrap();
        assert_eq!(f.ops.len(), 0);
        assert_eq!(f.strings.len(), 0);
        assert_eq!(f.width, 320.0);
    }

    #[test]
    fn rejects_bad_magic() {
        let mut b = header();
        b[0] = 0;
        assert!(decode(&b).is_err());
    }

    #[test]
    fn decodes_every_op_field_and_string() {
        let mut b = vec![0u8; HEADER + OP_BYTES + 6];
        b[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        b[4..6].copy_from_slice(&1u16.to_le_bytes());
        b[6..8].copy_from_slice(&1u16.to_le_bytes());
        b[8..12].copy_from_slice(&80f32.to_le_bytes());
        b[12..16].copy_from_slice(&60f32.to_le_bytes());
        b[16..20].copy_from_slice(&1u32.to_le_bytes());
        b[20..24].copy_from_slice(&1u32.to_le_bytes());
        let base = HEADER;
        b[base] = 8;
        b[base + 1] = 1;
        b[base + 4..base + 8].copy_from_slice(&7u32.to_le_bytes());
        b[base + 8..base + 12].copy_from_slice(&1.5f32.to_le_bytes());
        b[base + 12..base + 16].copy_from_slice(&2.5f32.to_le_bytes());
        b[base + 16..base + 20].copy_from_slice(&20f32.to_le_bytes());
        b[base + 20..base + 24].copy_from_slice(&10f32.to_le_bytes());
        b[base + 24..base + 28].copy_from_slice(&0xff10_2030u32.to_le_bytes());
        b[base + 28..base + 32].copy_from_slice(&45f32.to_le_bytes());
        b[base + 32..base + 36].copy_from_slice(&0xff40_5060u32.to_le_bytes());
        b[base + 36..base + 40].copy_from_slice(&0u32.to_le_bytes());
        let pos = HEADER + OP_BYTES;
        b[pos..pos + 4].copy_from_slice(&2u32.to_le_bytes());
        b[pos + 4] = b'x';
        b[pos + 5] = b'y';
        let f = decode(&b).unwrap();
        assert_eq!(f.ops.len(), 1);
        assert_eq!(f.ops[0].op, 8);
        assert_eq!(f.ops[0].flags, 1);
        assert_eq!(f.ops[0].node, 7);
        assert_eq!(f.ops[0].x, 1.5);
        assert_eq!(f.ops[0].color, 0xff10_2030);
        assert_eq!(f.ops[0].p0, 45.0);
        assert_eq!(f.ops[0].end_color, 0xff40_5060);
        assert_eq!(f.strings[0], "xy");
    }

    #[test]
    fn base64_roundtrip() {
        assert_eq!(decode_base64("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
    }
}
