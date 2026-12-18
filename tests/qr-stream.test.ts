import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  createBeamEnvelope,
  decodeBeamQrImage,
  decodeBeamQrStream,
  BeamFountainDecoder,
  generateBeamFrames,
  beamQrStream,
  pickBeamIndices,
  unwrapBeamEnvelope,
  verifyBeamEnvelope,
} from '../src/index.js';

describe('beamqr', () => {
  it('wraps, verifies, and unwraps JSON, string, and binary envelopes', () => {
    const jsonEnv = createBeamEnvelope({ hello: 'world', count: 42 });
    expect(verifyBeamEnvelope(jsonEnv)).toBe(true);
    expect(unwrapBeamEnvelope(jsonEnv)).toEqual({ hello: 'world', count: 42 });

    const utf8Text = 'AED 1,250.00 — café & résumé 🚀';
    const textEnv = createBeamEnvelope(utf8Text);
    const expectedSha = crypto
      .createHash('sha256')
      .update(utf8Text, 'utf8')
      .digest('hex');
    expect(textEnv.sha256).toBe(expectedSha);
    expect(verifyBeamEnvelope(textEnv)).toBe(true);

    const bytes = new Uint8Array([1, 2, 3, 254, 255]);
    const binEnv = createBeamEnvelope(bytes);
    expect(verifyBeamEnvelope(binEnv)).toBe(true);
    expect(unwrapBeamEnvelope<Uint8Array>(binEnv)).toEqual(bytes);
  });

  it('compresses repetitive payloads with gzip to reduce QR frames', async () => {
    const repetitive = {
      records: Array.from({ length: 80 }, (_, i) => ({
        category: 'Groceries',
        currency: 'AED',
        status: 'cleared',
        index: i,
      })),
    };

    const uncompressedFirst = generateBeamFrames(repetitive, {
      blockSize: 300,
    }).next();
    const compressedFirst = await beamQrStream(repetitive, {
      format: 'svg',
      blockSize: 300,
      compress: 'gzip',
    }).next();

    expect(uncompressedFirst.done).toBe(false);
    expect(compressedFirst.done).toBe(false);
    if (!uncompressedFirst.done && !compressedFirst.done) {
      expect(compressedFirst.value.totalBlocks).toBeLessThan(
        uncompressedFirst.value.totalBlocks
      );
    }

    async function* compressedPngStream() {
      for await (const frame of beamQrStream(repetitive, {
        format: 'png',
        blockSize: 300,
        compress: 'gzip',
        infinite: true,
        qr: { width: 300 },
      })) {
        yield frame.image;
      }
    }

    const result = await decodeBeamQrStream<typeof repetitive>(
      compressedPngStream()
    );
    expect(result.data).toEqual(repetitive);
  });

  it('solves via GF(2) Gaussian elimination when all received frames have degree >= 2', () => {
    const payload = { msg: 'x'.repeat(1400) };
    const degree2OrMoreFrames: string[] = [];
    let totalBlocks = 0;

    for (const item of generateBeamFrames(payload, {
      blockSize: 350,
      infinite: true,
    })) {
      totalBlocks = item.totalBlocks;
      if (pickBeamIndices(item.totalBlocks, item.seed).length >= 2) {
        degree2OrMoreFrames.push(item.frame);
        if (degree2OrMoreFrames.length >= totalBlocks * 3 + 10) break;
      }
    }

    const decoder = new BeamFountainDecoder();
    for (const frame of degree2OrMoreFrames) {
      const progress = decoder.push(frame);
      if (progress.complete) break;
    }

    expect(decoder.getProgress().complete).toBe(true);
    expect(decoder.getData<typeof payload>()).toEqual(payload);
  });

  it('generates a PNG QR stream and decodes it back to the original JSON payload', async () => {
    const payload = {
      type: 'ledger-sync',
      items: Array.from({ length: 25 }, (_, i) => ({
        id: `tx-${i + 1}`,
        amountMinor: (i + 1) * 150,
        currency: 'AED',
      })),
    };

    async function* imageStream() {
      for await (const frame of beamQrStream(payload, {
        format: 'png',
        blockSize: 350,
        infinite: true,
        qr: { width: 320, errorCorrectionLevel: 'M' },
      })) {
        yield frame.image;
      }
    }

    const result = await decodeBeamQrStream<typeof payload>(imageStream());
    expect(result.data).toEqual(payload);
    expect(result.progress.complete).toBe(true);
    expect(result.progress.totalBlocks).toBeGreaterThanOrEqual(1);
  });

  it('recovers binary data even when QR image frames are dropped', async () => {
    const binary = new Uint8Array(1200);
    for (let i = 0; i < binary.length; i++) {
      binary[i] = (i * 31) % 256;
    }

    async function* lossyImageStream() {
      let i = 0;
      for await (const frame of beamQrStream(binary, {
        format: 'png',
        blockSize: 300,
        infinite: true,
        qr: { width: 320 },
      })) {
        i += 1;
        if (i % 3 === 0) continue;
        yield frame.image;
      }
    }

    const result = await decodeBeamQrStream<Uint8Array>(lossyImageStream());
    expect(result.data).toEqual(binary);
  });

  it('supports svg and dataUrl QR stream formats', async () => {
    const framesSvg: string[] = [];
    for await (const f of beamQrStream({ ok: true }, { format: 'svg' })) {
      framesSvg.push(f.image);
    }
    expect(framesSvg.length).toBeGreaterThan(0);
    expect(framesSvg[0]).toContain('<svg');

    const framesUrl: string[] = [];
    for await (const f of beamQrStream({ ok: true }, { format: 'dataUrl' })) {
      framesUrl.push(f.image);
    }
    expect(framesUrl[0]).toMatch(/^data:image\/png;base64,/);
  });

  it('decodes a single PNG QR image and rejects incomplete streams', async () => {
    const payload = { message: 'a'.repeat(1200) };
    const firstFrame = await beamQrStream(payload, {
      format: 'png',
      blockSize: 300,
      compress: 'none',
    }).next();

    expect(firstFrame.done).toBe(false);
    if (!firstFrame.done) {
      const decoded = decodeBeamQrImage(firstFrame.value.image);
      expect(decoded).toBe(firstFrame.value.frame);

      await expect(decodeBeamQrStream([firstFrame.value.image])).rejects.toThrow(
        /QR stream ended before data could be reconstructed/
      );
    }
  });
});
