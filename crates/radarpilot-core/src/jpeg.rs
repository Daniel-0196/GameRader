//! Zero-dependency ITU-T T.81 Baseline Sequential DCT JPEG encoder (4:4:4 YCbCr)
//! for RadarPilot VLM frame uploads: ~12x smaller payload than PNG while keeping
//! crisp yellow ruler ticks & cyan tile badges (zero chroma subsampling bleed).

const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10,
    17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63,
];

const STD_LUMA_QUANT: [u32; 64] = [
    16, 11, 10, 16, 24, 40, 51, 61,
    12, 12, 14, 19, 26, 58, 60, 55,
    14, 13, 16, 24, 40, 57, 69, 56,
    14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77,
    24, 35, 55, 64, 81, 104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101,
    72, 92, 95, 98, 112, 100, 103, 99,
];

const STD_CHROMA_QUANT: [u32; 64] = [
    17, 18, 24, 47, 99, 99, 99, 99,
    18, 21, 26, 66, 99, 99, 99, 99,
    24, 26, 56, 99, 99, 99, 99, 99,
    47, 66, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
    99, 99, 99, 99, 99, 99, 99, 99,
];

const AAN_SCALE: [f32; 8] = [
    1.0,
    1.387039845,
    1.306562965,
    1.175875602,
    1.0,
    0.785694958,
    0.541196100,
    0.275899379,
];

const DC_LUMA_BITS: [u8; 16] = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_LUMA_VALS: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const DC_CHROMA_BITS: [u8; 16] = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_CHROMA_VALS: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const AC_LUMA_BITS: [u8; 16] = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const AC_LUMA_VALS: [u8; 162] = [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
    0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
    0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
    0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
    0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
    0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
    0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
    0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
    0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
    0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
    0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa,
];

const AC_CHROMA_BITS: [u8; 16] = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
const AC_CHROMA_VALS: [u8; 162] = [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
    0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
    0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
    0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
    0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
    0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
    0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
    0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
    0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
    0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
    0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
    0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
    0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
    0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa,
];

struct HuffTable {
    code: [u16; 256],
    len: [u8; 256],
}

fn build_huff(bits: &[u8; 16], vals: &[u8]) -> HuffTable {
    let mut ht = HuffTable {
        code: [0u16; 256],
        len: [0u8; 256],
    };
    let mut k = 0usize;
    let mut c: u32 = 0;
    for l in 1..=16usize {
        for _ in 0..bits[l - 1] {
            let sym = vals[k] as usize;
            ht.code[sym] = c as u16;
            ht.len[sym] = l as u8;
            c += 1;
            k += 1;
        }
        c <<= 1;
    }
    ht
}

struct JpegWriter<'a> {
    buf: &'a mut [u8],
    pos: usize,
    overflow: bool,
    bit_buf: u32,
    bit_cnt: u32,
}

impl<'a> JpegWriter<'a> {
    fn new(buf: &'a mut [u8]) -> Self {
        Self {
            buf,
            pos: 0,
            overflow: false,
            bit_buf: 0,
            bit_cnt: 0,
        }
    }

    #[inline(always)]
    fn push_byte(&mut self, b: u8) {
        if self.pos < self.buf.len() {
            self.buf[self.pos] = b;
            self.pos += 1;
        } else {
            self.overflow = true;
        }
    }

    fn push_slice(&mut self, data: &[u8]) {
        if self.pos + data.len() <= self.buf.len() {
            self.buf[self.pos..self.pos + data.len()].copy_from_slice(data);
            self.pos += data.len();
        } else {
            self.overflow = true;
        }
    }

    fn push_u16(&mut self, v: u16) {
        self.push_byte((v >> 8) as u8);
        self.push_byte((v & 0xff) as u8);
    }

    #[inline(always)]
    fn write_bits(&mut self, code: u32, nbits: u32) {
        self.bit_buf = (self.bit_buf << nbits) | (code & ((1u32 << nbits) - 1));
        self.bit_cnt += nbits;
        while self.bit_cnt >= 8 {
            self.bit_cnt -= 8;
            let byte = ((self.bit_buf >> self.bit_cnt) & 0xff) as u8;
            self.push_byte(byte);
            if byte == 0xff {
                self.push_byte(0x00);
            }
        }
    }

    fn flush_bits(&mut self) {
        if self.bit_cnt > 0 {
            let pad = 8 - self.bit_cnt;
            self.write_bits((1u32 << pad) - 1, pad);
        }
    }
}

/// Exact AAN forward 8x8 2D DCT (matches libjpeg jfdctflt / stb_image_write).
#[inline(always)]
fn fdct_8x8(d: &mut [f32; 64]) {
    // Pass 1: rows
    for r in 0..8 {
        let i = r * 8;
        let tmp0 = d[i] + d[i + 7];
        let tmp7 = d[i] - d[i + 7];
        let tmp1 = d[i + 1] + d[i + 6];
        let tmp6 = d[i + 1] - d[i + 6];
        let tmp2 = d[i + 2] + d[i + 5];
        let tmp5 = d[i + 2] - d[i + 5];
        let tmp3 = d[i + 3] + d[i + 4];
        let tmp4 = d[i + 3] - d[i + 4];

        let tmp10 = tmp0 + tmp3;
        let tmp13 = tmp0 - tmp3;
        let tmp11 = tmp1 + tmp2;
        let tmp12 = tmp1 - tmp2;

        d[i] = tmp10 + tmp11;
        d[i + 4] = tmp10 - tmp11;

        let z1 = (tmp12 + tmp13) * 0.707106781f32;
        d[i + 2] = tmp13 + z1;
        d[i + 6] = tmp13 - z1;

        let tmp10 = tmp4 + tmp5;
        let tmp11 = tmp5 + tmp6;
        let tmp12 = tmp6 + tmp7;

        let z5 = (tmp10 - tmp12) * 0.382683433f32;
        let z2 = 0.541196100f32 * tmp10 + z5;
        let z4 = 1.306562965f32 * tmp12 + z5;
        let z3 = tmp11 * 0.707106781f32;

        let z11 = tmp7 + z3;
        let z13 = tmp7 - z3;

        d[i + 5] = z13 + z2;
        d[i + 3] = z13 - z2;
        d[i + 1] = z11 + z4;
        d[i + 7] = z11 - z4;
    }

    // Pass 2: columns
    for c in 0..8 {
        let tmp0 = d[c] + d[c + 56];
        let tmp7 = d[c] - d[c + 56];
        let tmp1 = d[c + 8] + d[c + 48];
        let tmp6 = d[c + 8] - d[c + 48];
        let tmp2 = d[c + 16] + d[c + 40];
        let tmp5 = d[c + 16] - d[c + 40];
        let tmp3 = d[c + 24] + d[c + 32];
        let tmp4 = d[c + 24] - d[c + 32];

        let tmp10 = tmp0 + tmp3;
        let tmp13 = tmp0 - tmp3;
        let tmp11 = tmp1 + tmp2;
        let tmp12 = tmp1 - tmp2;

        d[c] = tmp10 + tmp11;
        d[c + 32] = tmp10 - tmp11;

        let z1 = (tmp12 + tmp13) * 0.707106781f32;
        d[c + 16] = tmp13 + z1;
        d[c + 48] = tmp13 - z1;

        let tmp10 = tmp4 + tmp5;
        let tmp11 = tmp5 + tmp6;
        let tmp12 = tmp6 + tmp7;

        let z5 = (tmp10 - tmp12) * 0.382683433f32;
        let z2 = 0.541196100f32 * tmp10 + z5;
        let z4 = 1.306562965f32 * tmp12 + z5;
        let z3 = tmp11 * 0.707106781f32;

        let z11 = tmp7 + z3;
        let z13 = tmp7 - z3;

        d[c + 40] = z13 + z2;
        d[c + 24] = z13 - z2;
        d[c + 8] = z11 + z4;
        d[c + 56] = z11 - z4;
    }
}

#[inline(always)]
fn bit_category_and_val(v: i32) -> (u32, u32) {
    if v == 0 {
        return (0, 0);
    }
    let abs_v = v.unsigned_abs();
    let nbits = 32 - abs_v.leading_zeros();
    let code = if v > 0 { abs_v } else { abs_v ^ ((1u32 << nbits) - 1) };
    (nbits, code)
}

#[inline(always)]
fn encode_du(
    w: &mut JpegWriter,
    block: &mut [f32; 64],
    fdtbl: &[f32; 64],
    dc_prev: i32,
    dc_huff: &HuffTable,
    ac_huff: &HuffTable,
) -> i32 {
    fdct_8x8(block);
    let mut zz = [0i32; 64];
    for i in 0..64 {
        let nat = ZIGZAG[i];
        let v = block[nat] * fdtbl[nat];
        zz[i] = if v >= 0.0 { (v + 0.5) as i32 } else { (v - 0.5) as i32 };
    }

    let dc = zz[0];
    let diff = dc - dc_prev;
    if diff == 0 {
        w.write_bits(dc_huff.code[0] as u32, dc_huff.len[0] as u32);
    } else {
        let (cat, bits) = bit_category_and_val(diff);
        let sym = cat as usize;
        w.write_bits(dc_huff.code[sym] as u32, dc_huff.len[sym] as u32);
        w.write_bits(bits, cat);
    }

    let mut end = 63usize;
    while end > 0 && zz[end] == 0 {
        end -= 1;
    }
    if end == 0 {
        w.write_bits(ac_huff.code[0] as u32, ac_huff.len[0] as u32);
        return dc;
    }

    let mut i = 1usize;
    while i <= end {
        let mut zero_run = 0usize;
        while i <= end && zz[i] == 0 {
            zero_run += 1;
            i += 1;
        }
        while zero_run >= 16 {
            w.write_bits(ac_huff.code[0xf0] as u32, ac_huff.len[0xf0] as u32);
            zero_run -= 16;
        }
        let (cat, bits) = bit_category_and_val(zz[i]);
        let sym = (zero_run << 4) | (cat as usize);
        w.write_bits(ac_huff.code[sym] as u32, ac_huff.len[sym] as u32);
        w.write_bits(bits, cat);
        i += 1;
    }
    if end < 63 {
        w.write_bits(ac_huff.code[0] as u32, ac_huff.len[0] as u32);
    }
    dc
}

fn write_dqt(w: &mut JpegWriter, table_id: u8, q_zz: &[u8; 64]) {
    w.push_u16(0xffdb);
    w.push_u16(67);
    w.push_byte(table_id);
    w.push_slice(q_zz);
}

fn write_dht(w: &mut JpegWriter, class_id: u8, bits: &[u8; 16], vals: &[u8]) {
    w.push_u16(0xffc4);
    w.push_u16((2 + 1 + 16 + vals.len()) as u16);
    w.push_byte(class_id);
    w.push_slice(bits);
    w.push_slice(vals);
}

pub fn encode_rgb_jpeg(rgb: &[u8], width: usize, height: usize, quality: u8, out: &mut [u8]) -> usize {
    if width == 0 || height == 0 || width > 65535 || height > 65535 || rgb.len() < width * height * 3 {
        return 0;
    }
    let q = (quality as u32).clamp(1, 100);
    let scale = if q < 50 { 5000 / q } else { 200 - q * 2 };

    let mut qy_nat = [0u8; 64];
    let mut qc_nat = [0u8; 64];
    let mut qy_zz = [0u8; 64];
    let mut qc_zz = [0u8; 64];
    let mut fdtbl_y = [0f32; 64];
    let mut fdtbl_c = [0f32; 64];

    for i in 0..64 {
        let vy = ((STD_LUMA_QUANT[i] * scale + 50) / 100).clamp(1, 255) as u8;
        let vc = ((STD_CHROMA_QUANT[i] * scale + 50) / 100).clamp(1, 255) as u8;
        qy_nat[i] = vy;
        qc_nat[i] = vc;
    }
    for i in 0..64 {
        qy_zz[i] = qy_nat[ZIGZAG[i]];
        qc_zz[i] = qc_nat[ZIGZAG[i]];
    }
    for r in 0..8 {
        for c in 0..8 {
            let idx = r * 8 + c;
            let denom = 8.0 * AAN_SCALE[r] * AAN_SCALE[c];
            fdtbl_y[idx] = 1.0 / (qy_nat[idx] as f32 * denom);
            fdtbl_c[idx] = 1.0 / (qc_nat[idx] as f32 * denom);
        }
    }

    let dc_y_ht = build_huff(&DC_LUMA_BITS, &DC_LUMA_VALS);
    let ac_y_ht = build_huff(&AC_LUMA_BITS, &AC_LUMA_VALS);
    let dc_c_ht = build_huff(&DC_CHROMA_BITS, &DC_CHROMA_VALS);
    let ac_c_ht = build_huff(&AC_CHROMA_BITS, &AC_CHROMA_VALS);

    let mut w = JpegWriter::new(out);

    // SOI + JFIF APP0
    w.push_u16(0xffd8);
    w.push_u16(0xffe0);
    w.push_u16(16);
    w.push_slice(b"JFIF\0");
    w.push_byte(1);
    w.push_byte(1);
    w.push_byte(0);
    w.push_u16(1);
    w.push_u16(1);
    w.push_byte(0);
    w.push_byte(0);

    // DQT
    write_dqt(&mut w, 0, &qy_zz);
    write_dqt(&mut w, 1, &qc_zz);

    // SOF0 (Baseline DCT, 8-bit, 3 components, 4:4:4 sampling 0x11)
    w.push_u16(0xffc0);
    w.push_u16(17);
    w.push_byte(8);
    w.push_u16(height as u16);
    w.push_u16(width as u16);
    w.push_byte(3);
    w.push_slice(&[1, 0x11, 0]);
    w.push_slice(&[2, 0x11, 1]);
    w.push_slice(&[3, 0x11, 1]);

    // DHT
    write_dht(&mut w, 0x00, &DC_LUMA_BITS, &DC_LUMA_VALS);
    write_dht(&mut w, 0x10, &AC_LUMA_BITS, &AC_LUMA_VALS);
    write_dht(&mut w, 0x01, &DC_CHROMA_BITS, &DC_CHROMA_VALS);
    write_dht(&mut w, 0x11, &AC_CHROMA_BITS, &AC_CHROMA_VALS);

    // SOS
    w.push_u16(0xffda);
    w.push_u16(12);
    w.push_byte(3);
    w.push_slice(&[1, 0x00]);
    w.push_slice(&[2, 0x11]);
    w.push_slice(&[3, 0x11]);
    w.push_byte(0);
    w.push_byte(63);
    w.push_byte(0);

    let mut dc_y = 0i32;
    let mut dc_cb = 0i32;
    let mut dc_cr = 0i32;
    let mut y_blk = [0f32; 64];
    let mut cb_blk = [0f32; 64];
    let mut cr_blk = [0f32; 64];

    let max_x = width - 1;
    let max_y = height - 1;
    let mut by = 0usize;
    while by < height {
        let mut bx = 0usize;
        while bx < width {
            for dy in 0..8 {
                let py = (by + dy).min(max_y);
                let row = py * width * 3;
                let dst_row = dy * 8;
                for dx in 0..8 {
                    let px = (bx + dx).min(max_x);
                    let p = row + px * 3;
                    let r = rgb[p] as f32;
                    let g = rgb[p + 1] as f32;
                    let b = rgb[p + 2] as f32;
                    let k = dst_row + dx;
                    y_blk[k] = 0.299 * r + 0.587 * g + 0.114 * b - 128.0;
                    cb_blk[k] = -0.168736 * r - 0.331264 * g + 0.5 * b;
                    cr_blk[k] = 0.5 * r - 0.418688 * g - 0.081312 * b;
                }
            }
            dc_y = encode_du(&mut w, &mut y_blk, &fdtbl_y, dc_y, &dc_y_ht, &ac_y_ht);
            dc_cb = encode_du(&mut w, &mut cb_blk, &fdtbl_c, dc_cb, &dc_c_ht, &ac_c_ht);
            dc_cr = encode_du(&mut w, &mut cr_blk, &fdtbl_c, dc_cr, &dc_c_ht, &ac_c_ht);
            if w.overflow {
                return 0;
            }
            bx += 8;
        }
        by += 8;
    }

    w.flush_bits();
    w.push_u16(0xffd9);
    if w.overflow { 0 } else { w.pos }
}
