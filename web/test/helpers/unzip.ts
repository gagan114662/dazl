import { crc32, inflateRawSync } from 'node:zlib'

// Reads a zip archive's entries through its central directory, the way Word and spreadsheet software open a file, and
// throws when an entry's stored checksum or size does not match its contents.
export function unzip(file: Buffer): Map<string, Buffer> {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('no end of central directory')
  const count = file.readUInt16LE(end + 10)
  let at = file.readUInt32LE(end + 16)
  const out = new Map<string, Buffer>()
  for (let i = 0; i < count; i++) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw new Error(`bad central entry ${i}`)
    const method = file.readUInt16LE(at + 10), crc = file.readUInt32LE(at + 16), packed = file.readUInt32LE(at + 20)
    const size = file.readUInt32LE(at + 24), nameLength = file.readUInt16LE(at + 28)
    const extra = file.readUInt16LE(at + 30), comment = file.readUInt16LE(at + 32), local = file.readUInt32LE(at + 42)
    const name = file.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    if (file.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad local header for ${name}`)
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28)
    const raw = file.subarray(start, start + packed)
    const data = method === 8 ? inflateRawSync(raw) : method === 0 ? Buffer.from(raw) : null
    if (!data) throw new Error(`unsupported method ${method} for ${name}`)
    if (data.length !== size || crc32(data) !== crc) throw new Error(`checksum or size mismatch for ${name}`)
    out.set(name, data)
    at += 46 + nameLength + extra + comment
  }
  return out
}
