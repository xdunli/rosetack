import Foundation
import AppKit

let roseNoString: UInt32 = 0xffff_ffff
let roseMagic: UInt32 = 0x524f_5345
let roseHeaderBytes = 32
let roseOpBytes = 40

struct RoseOp {
    let op: UInt8
    let flags: UInt8
    let node: UInt32
    let x: CGFloat
    let y: CGFloat
    let w: CGFloat
    let h: CGFloat
    let color: UInt32
    let param0: CGFloat
    let param1: CGFloat
    let endColor: UInt32
    let text: UInt32
}

struct RoseFrame {
    let width: CGFloat
    let height: CGFloat
    let flags: UInt16
    let ops: [RoseOp]
    let strings: [String]

    func string(_ index: UInt32) -> String {
        guard index != roseNoString, Int(index) < strings.count else { return "" }
        return strings[Int(index)]
    }
}

enum RoseFrameError: Error, CustomStringConvertible {
    case message(String)

    var description: String {
        switch self {
        case .message(let text): return text
        }
    }
}

struct RoseReader {
    let bytes: [UInt8]
    var offset = 0

    mutating func require(_ count: Int) throws {
        let result = offset.addingReportingOverflow(count)
        if result.overflow || result.partialValue > bytes.count {
            throw RoseFrameError.message("ROSE: read of \(count) bytes at \(offset) exceeds \(bytes.count)")
        }
    }

    mutating func u8() throws -> UInt8 {
        try require(1)
        defer { offset += 1 }
        return bytes[offset]
    }

    mutating func u16() throws -> UInt16 {
        try require(2)
        let value = UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
        offset += 2
        return value
    }

    mutating func u32() throws -> UInt32 {
        try require(4)
        let value = UInt32(bytes[offset])
            | (UInt32(bytes[offset + 1]) << 8)
            | (UInt32(bytes[offset + 2]) << 16)
            | (UInt32(bytes[offset + 3]) << 24)
        offset += 4
        return value
    }

    mutating func f32() throws -> CGFloat {
        let bits = try u32()
        return CGFloat(Float(bitPattern: bits))
    }

    mutating func utf8(_ count: Int) throws -> String {
        try require(count)
        let slice = bytes[offset..<(offset + count)]
        guard let text = String(bytes: slice, encoding: .utf8) else {
            throw RoseFrameError.message("ROSE: invalid UTF-8 string at \(offset)")
        }
        offset += count
        return text
    }
}

func decodeRoseBytes(_ bytes: [UInt8]) throws -> RoseFrame {
    guard bytes.count >= roseHeaderBytes else {
        throw RoseFrameError.message("ROSE: header shorter than 32 bytes")
    }
    var reader = RoseReader(bytes: bytes)
    guard try reader.u32() == roseMagic else {
        throw RoseFrameError.message("ROSE: bad magic")
    }
    guard try reader.u16() == 1 else {
        throw RoseFrameError.message("ROSE: unsupported wire version")
    }
    let flags = try reader.u16()
    guard flags & ~UInt16(3) == 0 else {
        throw RoseFrameError.message("ROSE: undefined header flags")
    }
    let width = try reader.f32()
    let height = try reader.f32()
    guard width.isFinite, width > 0, height.isFinite, height > 0 else {
        throw RoseFrameError.message("ROSE: invalid viewport")
    }
    let opCount = try reader.u32()
    let stringCount = try reader.u32()
    guard try reader.u32() == 0, try reader.u32() == 0 else {
        throw RoseFrameError.message("ROSE: reserved header words must be zero")
    }
    let opsEnd = roseHeaderBytes + Int(opCount) * roseOpBytes
    guard opsEnd <= bytes.count else {
        throw RoseFrameError.message("ROSE: truncated op table")
    }
    var ops: [RoseOp] = []
    ops.reserveCapacity(Int(opCount))
    for _ in 0..<Int(opCount) {
        let op = try reader.u8()
        let opFlags = try reader.u8()
        guard try reader.u16() == 0 else {
            throw RoseFrameError.message("ROSE: op reserved word must be zero")
        }
        // Fixed 40-byte records: keep unknown (future) codes; the painter skips them.
        guard op >= 1 else {
            throw RoseFrameError.message("ROSE: unknown op \(op)")
        }
        let node = try reader.u32()
        let x = try reader.f32()
        let y = try reader.f32()
        let w = try reader.f32()
        let h = try reader.f32()
        let color = try reader.u32()
        let param0 = try reader.f32()
        let p1bits = try reader.u32()
        let param1 = CGFloat(Float(bitPattern: p1bits))
        let text = try reader.u32()
        guard text == roseNoString || text < stringCount else {
            throw RoseFrameError.message("ROSE: string index out of range")
        }
        ops.append(RoseOp(
            op: op, flags: opFlags, node: node, x: x, y: y, w: w, h: h,
            color: color, param0: param0, param1: param1,
            endColor: op == 8 ? p1bits : 0, text: text
        ))
    }
    var strings: [String] = []
    strings.reserveCapacity(Int(stringCount))
    for _ in 0..<Int(stringCount) {
        let count = Int(try reader.u32())
        strings.append(try reader.utf8(count))
    }
    guard reader.offset == bytes.count else {
        throw RoseFrameError.message("ROSE: trailing bytes")
    }
    return RoseFrame(width: width, height: height, flags: flags, ops: ops, strings: strings)
}

func decodeRoseFrame(_ base64: String) throws -> RoseFrame {
    guard let data = Data(base64Encoded: base64, options: []) else {
        throw RoseFrameError.message("ROSE: invalid embedded base64")
    }
    return try decodeRoseBytes([UInt8](data))
}
