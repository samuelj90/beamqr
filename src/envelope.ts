import { fromBase64Url, sha256Hex, toBase64Url } from './codec.js';

export interface BeamEnvelope {
  version: 1;
  contentType: string;
  encoding: 'utf8' | 'base64url';
  sha256: string;
  createdAt: string;
  payload: string;
}

export interface CreateBeamEnvelopeOptions {
  contentType?: string;
}

/**
 * Wrap arbitrary string, binary (`Uint8Array`), or JSON-serializable data
 * into a SHA-256 integrity-verified v1 BeamEnvelope.
 */
export function createBeamEnvelope(
  data: unknown,
  options: CreateBeamEnvelopeOptions = {}
): BeamEnvelope {
  let payload: string;
  let encoding: 'utf8' | 'base64url';
  let contentType: string;

  if (data instanceof Uint8Array) {
    payload = toBase64Url(data);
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
 * Verify a BeamEnvelope's version and SHA-256 payload digest.
 */
export function verifyBeamEnvelope(envelope: BeamEnvelope): boolean {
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
 * Extract the original typed data from a verified BeamEnvelope.
 */
export function unwrapBeamEnvelope<T = unknown>(envelope: BeamEnvelope): T {
  if (!verifyBeamEnvelope(envelope)) {
    throw new Error('BeamEnvelope integrity verification failed');
  }
  if (envelope.encoding === 'base64url') {
    return fromBase64Url(envelope.payload) as T;
  }
  if (envelope.contentType.includes('application/json')) {
    return JSON.parse(envelope.payload) as T;
  }
  return envelope.payload as T;
}
