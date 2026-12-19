import { StringDecoder } from "node:string_decoder";

/** One fixed byte ring per stream. Appending a chunk allocates no wrappers or slices. */
export class OutputTail {
  private readonly bytes: Buffer;
  private position = 0;
  private length = 0;
  seen = 0;
  constructor(capacity: number) { this.bytes = Buffer.allocUnsafe(capacity); }
  append(chunk: Buffer): void {
    this.seen += chunk.length;
    const capacity = this.bytes.length;
    if (chunk.length >= capacity) {
      chunk.copy(this.bytes, 0, chunk.length - capacity); this.position = 0; this.length = capacity; return;
    }
    const first = Math.min(chunk.length, capacity - this.position);
    chunk.copy(this.bytes, this.position, 0, first);
    if (first < chunk.length) chunk.copy(this.bytes, 0, first);
    this.position = (this.position + chunk.length) % capacity;
    this.length = Math.min(capacity, this.length + chunk.length);
  }
  finish(prefix?: Buffer): string {
    const start = this.length < this.bytes.length ? 0 : this.position;
    const ordered = this.length === this.bytes.length && start !== 0 ? Buffer.allocUnsafe(this.length) : this.bytes;
    if (ordered !== this.bytes) { this.bytes.copy(ordered, 0, start); this.bytes.copy(ordered, this.length - start, 0, start); }
    // Skip an incomplete UTF-8 prefix only when the retained tail cut a character.
    let offset = 0;
    if (this.seen > this.length) while (offset < this.length && (ordered[offset]! & 0xc0) === 0x80) offset++;
    if (prefix && !this.truncated) {
      // One decoder bridges a UTF-8 sequence split between contiguous buffers.
      const decoder = new StringDecoder("utf8");
      return decoder.write(prefix) + decoder.end(ordered.subarray(0, this.length));
    }
    return ordered.toString("utf8", offset, this.length);
  }
  get truncated(): boolean { return this.seen > this.length; }
}
