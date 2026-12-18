import {
  fromBase64Url,
  gzipCompress,
  gzipDecompress,
  isGzipBytes,
  toBase64Url,
  utf8Decode,
  utf8Encode,
} from './codec.js';
import {
  createEnvelope,
  type CreateEnvelopeOptions,
  type TransferEnvelope,
  unwrapEnvelope,
  verifyEnvelope,
} from './envelope.js';

export type CompressionMode = 'auto' | 'gzip' | 'none';

export interface FountainEncodeOptions extends CreateEnvelopeOptions {
  /** Bytes per source block (default: 600). */
  blockSize?: number;
  /** Redundancy multiplier for finite encoding (default: 1.5). */
  redundancy?: number;
  /** Compression mode for async generators (default: 'auto'). */
  compress?: CompressionMode;
}

export interface FountainFrame {
  index: number;
  seed: number;
  totalBlocks: number;
  frame: string;
}

export interface FountainProgress {
  receivedFrames: number;
  solvedBlocks: number;
  totalBlocks: number;
  progress: number;
  complete: boolean;
}

function prng(seed: number): () => number {
  let s = (seed + 0x9e3779b9) >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

export function pickIndices(total: number, seed: number): number[] {
  const rand = prng(seed);
  const r = rand();
  const degree =
    total === 1 ? 1 : r < 0.35 ? 1 : r < 0.75 ? 2 : Math.min(total, 3);
  const picked = new Set<number>();
  while (picked.size < degree) {
    picked.add(Math.floor(rand() * total));
  }
  return Array.from(picked);
}

function splitBlocks(
  raw: Uint8Array,
  blockSize: number
): { blocks: Uint8Array[]; total: number; byteLength: number } {
  const total = Math.max(1, Math.ceil(raw.length / blockSize));
  const blocks: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const slice = raw.subarray(i * blockSize, (i + 1) * blockSize);
    const padded = new Uint8Array(blockSize);
    padded.set(slice);
    blocks.push(padded);
  }
  return { blocks, total, byteLength: raw.length };
}

function buildDropletFrame(
  blocks: Uint8Array[],
  total: number,
  byteLength: number,
  blockSize: number,
  seed: number
): string {
  const indices = pickIndices(total, seed);
  const xorBuf = new Uint8Array(blockSize);
  for (const idx of indices) {
    const block = blocks[idx];
    if (!block) continue;
    for (let b = 0; b < blockSize; b++) {
      xorBuf[b] = (xorBuf[b] ?? 0) ^ (block[b] ?? 0);
    }
  }
  return `LT1:${total}:${seed}:${byteLength}:${toBase64Url(xorBuf)}`;
}

function* emitFromBytes(
  raw: Uint8Array,
  blockSize: number,
  redundancy: number,
  infinite: boolean
): Generator<FountainFrame> {
  if (blockSize <= 0) {
    throw new Error('blockSize must be a positive integer');
  }

  const { blocks, total, byteLength } = splitBlocks(raw, blockSize);
  const limit = infinite
    ? Number.POSITIVE_INFINITY
    : Math.ceil(total * redundancy);

  for (let i = 0; i < limit; i++) {
    const seed = i + 1;
    yield {
      index: i,
      seed,
      totalBlocks: total,
      frame: buildDropletFrame(blocks, total, byteLength, blockSize, seed),
    };
  }
}

/**
 * Synchronous LT fountain frame generator (uncompressed).
 */
export function* generateFountainFrames(
  data: unknown,
  options: FountainEncodeOptions & { infinite?: boolean } = {}
): Generator<FountainFrame> {
  const envelope = createEnvelope(data, { contentType: options.contentType });
  const raw = utf8Encode(JSON.stringify(envelope));
  yield* emitFromBytes(
    raw,
    options.blockSize ?? 600,
    options.redundancy ?? 1.5,
    options.infinite ?? false
  );
}

/**
 * Async LT fountain frame generator with automatic gzip compression.
 */
export async function* generateFountainFramesAsync(
  data: unknown,
  options: FountainEncodeOptions & { infinite?: boolean } = {}
): AsyncGenerator<FountainFrame> {
  const envelope = createEnvelope(data, { contentType: options.contentType });
  const uncompressed = utf8Encode(JSON.stringify(envelope));
  const mode = options.compress ?? 'auto';

  let raw = uncompressed;
  if (mode === 'gzip' || (mode === 'auto' && uncompressed.length > 256)) {
    const compressed = await gzipCompress(uncompressed);
    if (mode === 'gzip' || compressed.length < uncompressed.length) {
      raw = compressed;
    }
  }

  yield* emitFromBytes(
    raw,
    options.blockSize ?? 600,
    options.redundancy ?? 1.5,
    options.infinite ?? false
  );
}

/**
 * Encode data into a finite array of Luby Transform (LT) fountain-coded frames.
 */
export function encodeFountain(
  data: unknown,
  options: FountainEncodeOptions = {}
): string[] {
  return Array.from(generateFountainFrames(data, options), (f) => f.frame);
}

interface Equation {
  indices: Set<number>;
  data: Uint8Array;
}

function xorInto(target: Uint8Array, source: Uint8Array): void {
  for (let i = 0; i < target.length; i++) {
    target[i] = (target[i] ?? 0) ^ (source[i] ?? 0);
  }
}

/**
 * Stateful LT fountain decoder using peeling propagation with a GF(2)
 * Gaussian elimination fallback when peeling stalls on degree >= 2 cycles.
 */
export class FountainDecoder {
  private totalBlocks = 0;
  private byteLength = 0;
  private receivedFrames = 0;
  private readonly seenSeeds = new Set<number>();
  private readonly equations: Equation[] = [];
  private readonly solved = new Map<number, Uint8Array>();
  private rawAssembled: Uint8Array | null = null;
  private envelope: TransferEnvelope | null = null;

  push(frame: string): FountainProgress {
    if (this.rawAssembled) {
      return this.getProgress();
    }

    const parts = frame.split(':');
    if (parts.length !== 5 || parts[0] !== 'LT1') {
      return this.getProgress();
    }

    const total = Number(parts[1]);
    const seed = Number(parts[2]);
    const byteLength = Number(parts[3]);
    const encoded = parts[4];

    if (
      !Number.isInteger(total) ||
      total <= 0 ||
      !Number.isInteger(seed) ||
      seed <= 0 ||
      !Number.isInteger(byteLength) ||
      byteLength <= 0 ||
      !encoded
    ) {
      return this.getProgress();
    }

    if (this.totalBlocks === 0) {
      this.totalBlocks = total;
      this.byteLength = byteLength;
    } else if (this.totalBlocks !== total || this.byteLength !== byteLength) {
      return this.getProgress();
    }

    if (this.seenSeeds.has(seed)) {
      return this.getProgress();
    }
    this.seenSeeds.add(seed);
    this.receivedFrames += 1;

    const data = fromBase64Url(encoded);
    this.equations.push({
      indices: new Set(pickIndices(total, seed)),
      data,
    });

    this.peel();

    if (
      this.solved.size < this.totalBlocks &&
      this.equations.length >= this.totalBlocks
    ) {
      this.solveGaussianGF2();
    }

    if (this.totalBlocks > 0 && this.solved.size === this.totalBlocks) {
      this.assembleRaw();
    }

    return this.getProgress();
  }

  private peel(): void {
    let progress = true;
    while (progress && this.solved.size < this.totalBlocks) {
      progress = false;
      for (const eq of this.equations) {
        for (const idx of Array.from(eq.indices)) {
          const known = this.solved.get(idx);
          if (known) {
            xorInto(eq.data, known);
            eq.indices.delete(idx);
          }
        }
        if (eq.indices.size === 1) {
          const onlyIdx = eq.indices.values().next().value;
          if (onlyIdx !== undefined) {
            this.solved.set(onlyIdx, new Uint8Array(eq.data));
            eq.indices.delete(onlyIdx);
            progress = true;
          }
        }
      }
    }
  }

  private solveGaussianGF2(): void {
    const active = this.equations.filter((eq) => eq.indices.size > 0);
    if (active.length === 0) return;

    const wordCount = Math.ceil(this.totalBlocks / 32);
    const rows = active.map((eq) => {
      const bits = new Uint32Array(wordCount);
      for (const idx of eq.indices) {
        const w = idx >>> 5;
        bits[w] = (bits[w] ?? 0) | (1 << (idx & 31));
      }
      return { bits, data: new Uint8Array(eq.data) };
    });

    const pivotRows = new Map<number, { bits: Uint32Array; data: Uint8Array }>();
    let rowCursor = 0;

    for (let col = 0; col < this.totalBlocks && rowCursor < rows.length; col++) {
      const wordIdx = col >>> 5;
      const mask = 1 << (col & 31);

      let pivotIdx = -1;
      for (let r = rowCursor; r < rows.length; r++) {
        const row = rows[r];
        if (row && ((row.bits[wordIdx] ?? 0) & mask) !== 0) {
          pivotIdx = r;
          break;
        }
      }
      if (pivotIdx === -1) continue;

      const tmp = rows[rowCursor];
      const piv = rows[pivotIdx];
      if (!tmp || !piv) continue;
      rows[rowCursor] = piv;
      rows[pivotIdx] = tmp;

      // Eliminate both above and below to reach Reduced Row Echelon Form
      for (let r = 0; r < rows.length; r++) {
        if (r === rowCursor) continue;
        const target = rows[r];
        if (target && ((target.bits[wordIdx] ?? 0) & mask) !== 0) {
          for (let w = 0; w < wordCount; w++) {
            target.bits[w] = (target.bits[w] ?? 0) ^ (piv.bits[w] ?? 0);
          }
          xorInto(target.data, piv.data);
        }
      }

      pivotRows.set(col, piv);
      rowCursor += 1;
    }

    for (const [col, row] of pivotRows.entries()) {
      let setBits = 0;
      for (let w = 0; w < wordCount; w++) {
        let v = row.bits[w] ?? 0;
        while (v !== 0) {
          v &= v - 1;
          setBits += 1;
        }
      }
      if (setBits === 1 && !this.solved.has(col)) {
        this.solved.set(col, new Uint8Array(row.data));
      }
    }
  }

  private assembleRaw(): void {
    const firstBlock = this.solved.get(0);
    if (!firstBlock) return;
    const totalLen = this.totalBlocks * firstBlock.length;
    const merged = new Uint8Array(totalLen);
    for (let i = 0; i < this.totalBlocks; i++) {
      const block = this.solved.get(i);
      if (!block) return;
      merged.set(block, i * block.length);
    }
    const raw = merged.subarray(0, this.byteLength);
    this.rawAssembled = raw;

    if (!isGzipBytes(raw)) {
      this.parseAndVerifyEnvelope(raw);
    }
  }

  private parseAndVerifyEnvelope(jsonBytes: Uint8Array): TransferEnvelope | null {
    try {
      const parsed = JSON.parse(utf8Decode(jsonBytes)) as TransferEnvelope;
      if (verifyEnvelope(parsed)) {
        this.envelope = parsed;
        return parsed;
      }
    } catch {
      // Invalid JSON or digest mismatch
    }
    return null;
  }

  /**
   * Finalize decoding (decompressing gzip if needed) and verify the SHA-256 envelope.
   */
  async finalize(): Promise<TransferEnvelope | null> {
    if (this.envelope) return this.envelope;
    if (!this.rawAssembled) return null;

    const bytes = isGzipBytes(this.rawAssembled)
      ? await gzipDecompress(this.rawAssembled)
      : this.rawAssembled;
    return this.parseAndVerifyEnvelope(bytes);
  }

  getProgress(): FountainProgress {
    const complete =
      this.totalBlocks > 0 &&
      this.solved.size === this.totalBlocks &&
      this.rawAssembled !== null;
    const progress =
      this.totalBlocks > 0 ? this.solved.size / this.totalBlocks : 0;
    return {
      receivedFrames: this.receivedFrames,
      solvedBlocks: this.solved.size,
      totalBlocks: this.totalBlocks,
      progress,
      complete,
    };
  }

  getEnvelope(): TransferEnvelope | null {
    return this.envelope;
  }

  getData<T = unknown>(): T | null {
    if (!this.envelope) return null;
    return unwrapEnvelope<T>(this.envelope);
  }
}

/**
 * Decode an iterable of uncompressed LT fountain-coded frames into a verified TransferEnvelope.
 */
export function decodeFountain(
  frames: Iterable<string>
): TransferEnvelope | null {
  const decoder = new FountainDecoder();
  for (const frame of frames) {
    const status = decoder.push(frame);
    if (status.complete) {
      return decoder.getEnvelope();
    }
  }
  return decoder.getEnvelope();
}
