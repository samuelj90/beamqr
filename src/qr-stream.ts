import jsQRModule from 'jsqr';
import { PNG } from 'pngjs';
import QRCode from 'qrcode';

const jsQR =
  (jsQRModule as unknown as { default?: typeof jsQRModule.default }).default ??
  (jsQRModule as unknown as typeof jsQRModule.default);

import { type BeamEnvelope } from './envelope.js';
import {
  type BeamEncodeOptions,
  BeamFountainDecoder,
  type BeamProgress,
  generateBeamFramesAsync,
} from './fountain.js';

export type BeamQrFormat = 'png' | 'svg' | 'dataUrl';

export interface BeamQrRenderOptions {
  /** QR error correction level (default: 'M'). */
  errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
  /** Output image width in pixels (default: 400). */
  width?: number;
  /** Quiet zone margin in modules (default: 2). */
  margin?: number;
}

export interface BeamQrOptions<F extends BeamQrFormat = 'png'>
  extends BeamEncodeOptions {
  /** Output format for each QR frame (default: 'png'). */
  format?: F;
  /** Emit frames indefinitely until consumer breaks (default: false). */
  infinite?: boolean;
  /** QR rendering options. */
  qr?: BeamQrRenderOptions;
}

export type BeamQrImagePayload<F extends BeamQrFormat> = F extends 'png'
  ? Uint8Array
  : string;

export interface BeamQrFrame<F extends BeamQrFormat = 'png'> {
  index: number;
  seed: number;
  totalBlocks: number;
  frame: string;
  image: BeamQrImagePayload<F>;
}

/**
 * Generate an async stream of QR code images encoding the input data
 * via rateless LT fountain codes (with automatic gzip compression).
 */
export async function* beamQrStream<F extends BeamQrFormat = 'png'>(
  data: unknown,
  options: BeamQrOptions<F> = {}
): AsyncGenerator<BeamQrFrame<F>> {
  const format = (options.format ?? 'png') as F;
  const qrOpts = {
    errorCorrectionLevel: options.qr?.errorCorrectionLevel ?? 'M',
    width: options.qr?.width ?? 400,
    margin: options.qr?.margin ?? 2,
  };

  for await (const item of generateBeamFramesAsync(data, {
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
      image: image as BeamQrImagePayload<F>,
    };
  }
}

export interface RawRgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type BeamQrImageInput = Uint8Array | RawRgbaImage;

/**
 * Decode a single QR image (PNG bytes or raw RGBA ImageData) into its string payload.
 */
export function decodeBeamQrImage(input: BeamQrImageInput): string | null {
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

export interface BeamQrStepResult {
  decodedFrame: string | null;
  progress: BeamProgress;
  complete: boolean;
}

/**
 * Stateful QR image stream decoder. Feed PNG bytes or raw RGBA camera frames
 * until `complete` is true, then call `await finalize()` and read `getData()`.
 */
export class BeamQrDecoder {
  private readonly fountain = new BeamFountainDecoder();

  pushImage(input: BeamQrImageInput): BeamQrStepResult {
    const decodedFrame = decodeBeamQrImage(input);
    const progress = decodedFrame
      ? this.fountain.push(decodedFrame)
      : this.fountain.getProgress();

    return {
      decodedFrame,
      progress,
      complete: progress.complete,
    };
  }

  pushFrame(frame: string): BeamProgress {
    return this.fountain.push(frame);
  }

  async finalize(): Promise<BeamEnvelope | null> {
    return this.fountain.finalize();
  }

  getProgress(): BeamProgress {
    return this.fountain.getProgress();
  }

  getEnvelope(): BeamEnvelope | null {
    return this.fountain.getEnvelope();
  }

  getData<T = unknown>(): T | null {
    return this.fountain.getData<T>();
  }
}

export interface BeamQrDecodeOptions {
  onProgress?: (progress: BeamProgress) => void;
}

export interface BeamQrResult<T = unknown> {
  envelope: BeamEnvelope;
  data: T;
  progress: BeamProgress;
}

/**
 * Consume an async or sync stream of QR images (PNG bytes or raw RGBA frames),
 * stop as soon as all fountain blocks are solved, decompress & verify SHA-256,
 * and return the regenerated data.
 */
export async function decodeBeamQrStream<T = unknown>(
  imageStream: AsyncIterable<BeamQrImageInput> | Iterable<BeamQrImageInput>,
  options: BeamQrDecodeOptions = {}
): Promise<BeamQrResult<T>> {
  const decoder = new BeamQrDecoder();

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
