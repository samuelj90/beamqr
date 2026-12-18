import jsQRModule from 'jsqr';
import { PNG } from 'pngjs';
import QRCode from 'qrcode';

const jsQR =
  (jsQRModule as unknown as { default?: typeof jsQRModule.default }).default ??
  (jsQRModule as unknown as typeof jsQRModule.default);

import { type TransferEnvelope } from './envelope.js';
import {
  FountainDecoder,
  type FountainEncodeOptions,
  type FountainProgress,
  generateFountainFramesAsync,
} from './fountain.js';

export type QrOutputFormat = 'png' | 'svg' | 'dataUrl';

export interface QrRenderOptions {
  /** QR error correction level (default: 'M'). */
  errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
  /** Output image width in pixels (default: 400). */
  width?: number;
  /** Quiet zone margin in modules (default: 2). */
  margin?: number;
}

export interface QrStreamOptions<F extends QrOutputFormat = 'png'>
  extends FountainEncodeOptions {
  /** Output format for each QR frame (default: 'png'). */
  format?: F;
  /** Emit frames indefinitely until consumer breaks (default: false). */
  infinite?: boolean;
  /** QR rendering options. */
  qr?: QrRenderOptions;
}

export type QrImagePayload<F extends QrOutputFormat> = F extends 'png'
  ? Uint8Array
  : string;

export interface QrStreamFrame<F extends QrOutputFormat = 'png'> {
  index: number;
  seed: number;
  totalBlocks: number;
  frame: string;
  image: QrImagePayload<F>;
}

/**
 * Generate an async stream of QR code images encoding the input data
 * via rateless LT fountain codes (with automatic gzip compression).
 */
export async function* generateQrStream<F extends QrOutputFormat = 'png'>(
  data: unknown,
  options: QrStreamOptions<F> = {}
): AsyncGenerator<QrStreamFrame<F>> {
  const format = (options.format ?? 'png') as F;
  const qrOpts = {
    errorCorrectionLevel: options.qr?.errorCorrectionLevel ?? 'M',
    width: options.qr?.width ?? 400,
    margin: options.qr?.margin ?? 2,
  };

  for await (const item of generateFountainFramesAsync(data, {
    blockSize: options.blockSize,
    redundancy: options.redundancy,
    contentType: options.contentType,
    compress: options.compress,
    infinite: options.infinite,
  })) {
    let image: Uint8Array | string;
    if (format === 'svg') {
      image = await QRCode.toString(item.frame, {
        ...qrOpts,
        type: 'svg',
      });
    } else if (format === 'dataUrl') {
      image = await QRCode.toDataURL(item.frame, {
        ...qrOpts,
        type: 'image/png',
      });
    } else {
      const buf = await QRCode.toBuffer(item.frame, {
        ...qrOpts,
        type: 'png',
      });
      image = new Uint8Array(buf);
    }

    yield {
      index: item.index,
      seed: item.seed,
      totalBlocks: item.totalBlocks,
      frame: item.frame,
      image: image as QrImagePayload<F>,
    };
  }
}

export interface RawRgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type QrImageInput = Uint8Array | RawRgbaImage;

/**
 * Decode a single QR image (PNG bytes or raw RGBA ImageData) into its string payload.
 */
export function decodeQrImage(input: QrImageInput): string | null {
  let rgba: Uint8ClampedArray;
  let width: number;
  let height: number;

  if (input instanceof Uint8Array) {
    const png = PNG.sync.read(Buffer.from(input));
    rgba = new Uint8ClampedArray(png.data);
    width = png.width;
    height = png.height;
  } else {
    rgba = input.data;
    width = input.width;
    height = input.height;
  }

  const result = jsQR(rgba, width, height, {
    inversionAttempts: 'attemptBoth',
  });
  return result?.data ?? null;
}

export interface QrDecodeStepResult {
  decodedFrame: string | null;
  progress: FountainProgress;
  complete: boolean;
}

/**
 * Stateful QR image stream decoder. Feed PNG bytes or raw RGBA camera frames
 * until `complete` is true, then call `await finalize()` and read `getData()`.
 */
export class QrStreamDecoder {
  private readonly fountain = new FountainDecoder();

  pushImage(input: QrImageInput): QrDecodeStepResult {
    const decodedFrame = decodeQrImage(input);
    const progress = decodedFrame
      ? this.fountain.push(decodedFrame)
      : this.fountain.getProgress();

    return {
      decodedFrame,
      progress,
      complete: progress.complete,
    };
  }

  pushFrame(frame: string): FountainProgress {
    return this.fountain.push(frame);
  }

  async finalize(): Promise<TransferEnvelope | null> {
    return this.fountain.finalize();
  }

  getProgress(): FountainProgress {
    return this.fountain.getProgress();
  }

  getEnvelope(): TransferEnvelope | null {
    return this.fountain.getEnvelope();
  }

  getData<T = unknown>(): T | null {
    return this.fountain.getData<T>();
  }
}

export interface DecodeQrStreamOptions {
  onProgress?: (progress: FountainProgress) => void;
}

export interface DecodedTransferResult<T = unknown> {
  envelope: TransferEnvelope;
  data: T;
  progress: FountainProgress;
}

/**
 * Consume an async or sync stream of QR images (PNG bytes or raw RGBA frames),
 * stop as soon as all fountain blocks are solved, decompress & verify SHA-256,
 * and return the regenerated data.
 */
export async function decodeQrStream<T = unknown>(
  imageStream: AsyncIterable<QrImageInput> | Iterable<QrImageInput>,
  options: DecodeQrStreamOptions = {}
): Promise<DecodedTransferResult<T>> {
  const decoder = new QrStreamDecoder();

  for await (const image of imageStream) {
    const step = decoder.pushImage(image);
    options.onProgress?.(step.progress);

    if (step.complete) {
      const envelope = await decoder.finalize();
      const data = decoder.getData<T>();
      if (envelope && data !== null) {
        return {
          envelope,
          data,
          progress: step.progress,
        };
      }
      throw new Error('Decoded QR stream failed integrity verification');
    }
  }

  const finalProgress = decoder.getProgress();
  throw new Error(
    `QR stream ended before data could be reconstructed (${finalProgress.solvedBlocks}/${finalProgress.totalBlocks} blocks solved)`
  );
}
