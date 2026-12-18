# Offline Data Transfer Wire Contract (v1)

Language-agnostic specification for lossless, rateless optical QR stream data transfer.

## 1. Envelope Format

```json
{
  "version": 1,
  "contentType": "application/json",
  "encoding": "utf8",
  "sha256": "<64-char hex SHA-256 of payload>",
  "createdAt": "2026-12-18T00:00:00.000Z",
  "payload": "<UTF-8 string or base64url>"
}
```

Receivers MUST recompute `SHA-256(payload)` and reject mismatches.

## 2. Rateless LT Fountain Frame Format

Each QR code encodes a single UTF-8 frame:

```text
LT1:<totalBlocks>:<seed>:<byteLength>:<base64url>
```

- `totalBlocks`: positive integer number of source blocks.
- `seed`: 1-based positive integer PRNG seed for the droplet.
- `byteLength`: total UTF-8 byte length of the serialized Envelope JSON.
- `base64url`: XOR combination of the selected source blocks.

### Degree & Index Selection PRNG

Using 32-bit Mulberry32 initialized with `s = (seed + 0x9e3779b9) >>> 0`:
- First draw `r`:
  - `degree = totalBlocks === 1 ? 1 : r < 0.35 ? 1 : r < 0.75 ? 2 : min(totalBlocks, 3)`
- Subsequent draws pick `degree` unique block indices in `0 .. totalBlocks - 1`.

Receivers peel degree-1 equations iteratively (falling back to GF(2) Gaussian elimination when needed) until all `totalBlocks` are solved, slice to `byteLength`, decompress gzip if the assembled payload starts with `0x1f 0x8b`, parse the Envelope JSON, and verify `sha256`.
