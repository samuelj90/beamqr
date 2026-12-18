# beamqr

Generic TypeScript/Node.js library for **lossless optical data transfer** over animated or sequential **QR code streams**, powered by rateless **Luby Transform (LT) fountain codes** and SHA-256 envelope verification.

- **Generate QR streams** (`png`, `svg`, or `dataUrl`) from any JSON, string, or binary (`Uint8Array`) payload — finite or infinite rateless streams.
- **Read QR image streams** (PNG buffers or raw RGBA `ImageData` frames) out-of-order with dropped frames and reconstruct the original data as soon as enough blocks are solved.
- **Language-agnostic wire contract** documented in [CONTRACT.md](./CONTRACT.md).

## Installation

```bash
pnpm add beamqr
```

## Quick Start

### 1. Generate a QR Stream & Decode It

```ts
import { beamQrStream, decodeBeamQrStream } from 'beamqr';

const payload = {
  batchId: 'vouchers-2026-12',
  records: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, amount: 2500 })),
};

// Stream PNG QR frames (can be infinite: true for continuous camera loops)
async function* qrPngStream() {
  for await (const qr of beamQrStream(payload, {
    format: 'png',
    blockSize: 500,
    infinite: true,
  })) {
    yield qr.image; // Uint8Array (PNG)
  }
}

// Receiver reads the QR image stream, handles dropped/out-of-order frames,
// and resolves as soon as the full payload is reconstructed & SHA-256 verified.
const result = await decodeBeamQrStream<typeof payload>(qrPngStream(), {
  onProgress: (p) => console.log(`${p.solvedBlocks}/${p.totalBlocks} blocks`),
});

console.log(result.data.batchId); // "vouchers-2026-12"
```

### 2. Stateful Frame-by-Frame Decoding (Camera / Canvas)

```ts
import { BeamQrDecoder } from 'beamqr';

const decoder = new BeamQrDecoder();

// Pass raw RGBA ImageData from a <canvas> or PNG Uint8Array frames
const step = decoder.pushImage({ data: rgbaClampedArray, width, height });
if (step.complete) {
  const data = decoder.getData();
}
```

## API

- `beamQrStream(data, options?)` — Async generator yielding `{ index, seed, totalBlocks, frame, image }` (`png` | `svg` | `dataUrl`).
- `decodeBeamQrStream(imageStream, options?)` — Consumes an `AsyncIterable` or `Iterable` of PNG bytes / RGBA frames and returns `{ envelope, data, progress }`.
- `decodeBeamQrImage(input)` — Decodes a single PNG or RGBA image to its QR string payload.
- `BeamQrDecoder` — Stateful decoder for frame-by-frame camera/UI loops.
- `generateBeamFrames`, `encodeBeamFountain`, `decodeBeamFountain`, `BeamFountainDecoder` — Raw `LT1:...` fountain-code primitives without QR rendering.
- `createBeamEnvelope`, `verifyBeamEnvelope`, `unwrapBeamEnvelope` — SHA-256 envelope helpers.

## License

MIT © [Samuel J Mathew](mailto:samuelj90@gmail.com)
