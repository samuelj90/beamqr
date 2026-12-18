import crypto from 'node:crypto';

export interface TransferEnvelope {
  version: 1;
  contentType: string;
  encoding: 'utf8' | 'base64url';
  sha256: string;
  createdAt: string;
  payload: string;
}

export interface CreateEnvelopeOptions {
  contentType?: string;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Wrap arbitrary string, binary (`Uint8Array`), or JSON-serializable data
 * into a SHA-256 integrity-verified v1 TransferEnvelope.
 */
export function createEnvelope(
  data: unknown,
  options: CreateEnvelopeOptions = {}
): TransferEnvelope {
  let payload: string;
  let encoding: 'utf8' | 'base64url';
  let contentType: string;

  if (data instanceof Uint8Array) {
    payload = Buffer.from(data).toString('base64url');
    encoding = 'base64url';
    contentType = options.contentType ?? 'application/octet-stream';
  } else if (typeof data === 'string') {
    payload = data;
    encoding = 'utf8';
    contentType = options.contentType ?? 'text/plain; charset=utf-8';
  } else {
    payload = JSON.stringify(data);
    encoding = 'utf8';
    contentType = options.contentType ?? 'application/json';
  }

  return {
    version: 1,
    contentType,
    encoding,
    sha256: sha256Hex(payload),
    createdAt: new Date().toISOString(),
    payload,
  };
}

/**
 * Verify a TransferEnvelope's version and SHA-256 payload digest.
 */
export function verifyEnvelope(envelope: TransferEnvelope): boolean {
  if (
    !envelope ||
    envelope.version !== 1 ||
    typeof envelope.payload !== 'string' ||
    typeof envelope.sha256 !== 'string'
  ) {
    return false;
  }
  return sha256Hex(envelope.payload) === envelope.sha256;
}

/**
 * Extract the original typed data from a verified TransferEnvelope.
 */
export function unwrapEnvelope<T = unknown>(envelope: TransferEnvelope): T {
  if (!verifyEnvelope(envelope)) {
    throw new Error('Envelope integrity verification failed');
  }
  if (envelope.encoding === 'base64url') {
    return new Uint8Array(Buffer.from(envelope.payload, 'base64url')) as T;
  }
  if (envelope.contentType.includes('application/json')) {
    return JSON.parse(envelope.payload) as T;
  }
  return envelope.payload as T;
}
