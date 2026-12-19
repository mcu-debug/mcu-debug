/** SWO/RTT payloads can be shorter than a word; zero-pad them to 4 bytes (little-endian). */
function word(buffer: Buffer): Buffer {
    if (buffer.length >= 4) {
        return buffer;
    }
    const tmp = Buffer.alloc(4);
    buffer.copy(tmp);
    return tmp;
}

export function parseFloat(buffer: Buffer): number {
    return word(buffer).readFloatLE(0);
}

export function parseSigned(buffer: Buffer): number {
    return word(buffer).readInt32LE(0);
}

export function parseUnsigned(buffer: Buffer): number {
    return word(buffer).readUInt32LE(0);
}

export function parseQ(buffer: Buffer, _mask: number, shift: number) {
    const value = parseSigned(buffer);

    // Qm.n fixed-point stores a signed 32-bit integer scaled by 2^n.
    return value / 2 ** shift;
}

export function parseUQ(buffer: Buffer, _mask: number, shift: number) {
    const value = parseUnsigned(buffer);

    // UQm.n fixed-point uses the same scale as Qm.n without signed interpretation.
    return value / 2 ** shift;
}

export const decoders: { [key: string]: (buf: Buffer) => number } = {
    signed: parseSigned,
    float: parseFloat,
    Q8_24: (buffer) => parseQ(buffer, 0xffffff, 24),
    Q16_16: (buffer) => parseQ(buffer, 0xffff, 16),
    Q24_8: (buffer) => parseQ(buffer, 0xff, 8),
    UQ8_24: (buffer) => parseUQ(buffer, 0xffffff, 24),
    UQ16_16: (buffer) => parseUQ(buffer, 0xffff, 16),
    UQ24_8: (buffer) => parseUQ(buffer, 0xff, 8),
    unsigned: parseUnsigned,
};
