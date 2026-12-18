import { describe, expect, it } from 'vitest';

import {
  createEnvelope,
  decodeQrImage,
  decodeQrStream,
  generateQrStream,
  unwrapEnvelope,
  verifyEnvelope,
} from '../src/index.js';

describe('offline-data-transfer', () => {
  it('wraps, verifies, and unwraps JSON, string, and binary envelopes', () => {
    const jsonEnv = createEnvelope({ hello: 'world', count: 42 });
    expect(verifyEnvelope(jsonEnv)).toBe(true);
    expect(unwrapEnvelope(jsonEnv)).toEqual({ hello: 'world', count: 42 });

    const bytes = new Uint8Array([1, 2, 3, 254, 255]);
    const binEnv = createEnvelope(bytes);
    expect(verifyEnvelope(binEnv)).toBe(true);
    expect(unwrapEnvelope<Uint8Array>(binEnv)).toEqual(bytes);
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
      for await (const frame of generateQrStream(payload, {
        format: 'png',
        blockSize: 350,
        infinite: true,
        qr: { width: 320, errorCorrectionLevel: 'M' },
      })) {
        yield frame.image;
      }
    }

    const result = await decodeQrStream<typeof payload>(imageStream());
    expect(result.data).toEqual(payload);
    expect(result.progress.complete).toBe(true);
    expect(result.progress.totalBlocks).toBeGreaterThan(1);
  });

  it('recovers binary data even when QR image frames are dropped', async () => {
    const binary = new Uint8Array(1200);
    for (let i = 0; i < binary.length; i++) {
      binary[i] = (i * 31) % 256;
    }

    async function* lossyImageStream() {
      let i = 0;
      for await (const frame of generateQrStream(binary, {
        format: 'png',
        blockSize: 300,
        infinite: true,
        qr: { width: 320 },
      })) {
        i += 1;
        // Drop every 3rd QR image frame to simulate camera frame loss
        if (i % 3 === 0) continue;
        yield frame.image;
      }
    }

    const result = await decodeQrStream<Uint8Array>(lossyImageStream());
    expect(result.data).toEqual(binary);
  });

  it('supports svg and dataUrl QR stream formats', async () => {
    const framesSvg: string[] = [];
    for await (const f of generateQrStream({ ok: true }, { format: 'svg' })) {
      framesSvg.push(f.image);
    }
    expect(framesSvg.length).toBeGreaterThan(0);
    expect(framesSvg[0]).toContain('<svg');

    const framesUrl: string[] = [];
    for await (const f of generateQrStream({ ok: true }, { format: 'dataUrl' })) {
      framesUrl.push(f.image);
    }
    expect(framesUrl[0]).toMatch(/^data:image\/png;base64,/);
  });

  it('decodes a single PNG QR image and rejects incomplete streams', async () => {
    const payload = { message: 'a'.repeat(1200) };
    const firstFrame = await generateQrStream(payload, {
      format: 'png',
      blockSize: 300,
    }).next();

    expect(firstFrame.done).toBe(false);
    if (!firstFrame.done) {
      const decoded = decodeQrImage(firstFrame.value.image);
      expect(decoded).toBe(firstFrame.value.frame);

      await expect(decodeQrStream([firstFrame.value.image])).rejects.toThrow(
        /QR stream ended before data could be reconstructed/
      );
    }
  });
});
