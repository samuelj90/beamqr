import {
  createEnvelope,
  type CreateEnvelopeOptions,
  type TransferEnvelope,
  unwrapEnvelope,
  verifyEnvelope,
} from './envelope.js';

export interface FountainEncodeOptions extends CreateEnvelopeOptions {
  /** Bytes per source block (default: 600). */
  blockSize?: number;
  /** Redundancy multiplier for finite encoding (default: 1.5). */
  redundancy?: number;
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
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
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
  raw: Buffer,
  blockSize: number
): { blocks: Buffer[]; total: number; byteLength: number } {
  const total = Math.max(1, Math.ceil(raw.length / blockSize));
  const blocks: Buffer[] = [];
  for (let i = 0; i < total; i++) {
    const slice = raw.subarray(i * blockSize, (i + 1) * blockSize);
    const padded = Buffer.alloc(blockSize);
    slice.copy(padded);
    blocks.push(padded);
  }
  return { blocks, total, byteLength: raw.length };
}

function buildDropletFrame(
  blocks: Buffer[],
  total: number,
  byteLength: number,
  blockSize: number,
  seed: number
): string {
  const indices = pickIndices(total, seed);
  const xorBuf = Buffer.alloc(blockSize);
  for (const idx of indices) {
    const block = blocks[idx];
    if (!block) continue;
    for (let b = 0; b < blockSize; b++) {
      xorBuf[b] = (xorBuf[b] ?? 0) ^ (block[b] ?? 0);
    }
  }
  return `LT1:${total}:${seed}:${byteLength}:${xorBuf.toString('base64url')}`;
}

/**
 * Infinite/streaming Luby Transform (LT) fountain frame generator.
 * Yields `LT1:<totalBlocks>:<seed>:<byteLength>:<base64url>` frames.
 */
export function* generateFountainFrames(
  data: unknown,
  options: FountainEncodeOptions & { infinite?: boolean } = {}
): Generator<FountainFrame> {
  const blockSize = options.blockSize ?? 600;
  const redundancy = options.redundancy ?? 1.5;
  const infinite = options.infinite ?? false;

  if (blockSize <= 0) {
    throw new Error('blockSize must be a positive integer');
  }

  const envelope = createEnvelope(data, { contentType: options.contentType });
  const raw = Buffer.from(JSON.stringify(envelope), 'utf8');
  const { blocks, total, byteLength } = splitBlocks(raw, blockSize);
  const limit = infinite ? Number.POSITIVE_INFINITY : Math.ceil(total * redundancy);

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
  data: Buffer;
}

/**
 * Stateful peeling decoder for Luby Transform (LT) fountain-coded frames.
 * Supports out-of-order, duplicate, and dropped frames.
 */
export class FountainDecoder {
  private totalBlocks = 0;
  private byteLength = 0;
  private receivedFrames = 0;
  private readonly seenSeeds = new Set<number>();
  private readonly equations: Equation[] = [];
  private readonly solved = new Map<number, Buffer>();
  private envelope: TransferEnvelope | null = null;

  push(frame: string): FountainProgress {
    if (this.envelope) {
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

    const data = Buffer.from(encoded, 'base64url');
    this.equations.push({
      indices: new Set(pickIndices(total, seed)),
      data,
    });

    this.peel();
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
            for (let b = 0; b < eq.data.length; b++) {
              eq.data[b] = (eq.data[b] ?? 0) ^ (known[b] ?? 0);
            }
            eq.indices.delete(idx);
          }
        }
        if (eq.indices.size === 1) {
          const onlyIdx = eq.indices.values().next().value;
          if (onlyIdx !== undefined) {
            this.solved.set(onlyIdx, Buffer.from(eq.data));
            eq.indices.delete(onlyIdx);
            progress = true;
          }
        }
      }
    }

    if (this.totalBlocks > 0 && this.solved.size === this.totalBlocks) {
      const ordered: Buffer[] = [];
      for (let i = 0; i < this.totalBlocks; i++) {
        const block = this.solved.get(i);
        if (!block) return;
        ordered.push(block);
      }
      const assembled = Buffer.concat(ordered).subarray(0, this.byteLength);
      try {
        const parsed = JSON.parse(assembled.toString('utf8')) as TransferEnvelope;
        if (verifyEnvelope(parsed)) {
          this.envelope = parsed;
        }
      } catch {
        // Leave envelope null if assembled payload is corrupt
      }
    }
  }

  getProgress(): FountainProgress {
    const complete = this.envelope !== null;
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
 * Decode an iterable of LT fountain-coded frames into a verified TransferEnvelope.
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
