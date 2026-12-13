// MohoBot pure-JS SHA-256 fallback for non-secure contexts.
//
// crypto.subtle only exists in secure contexts (https / localhost).
// The dashboard is commonly opened over a LAN IP via plain http
// (http://192.168.x.x:port), where crypto.subtle is undefined and the
// multipart/binary confirmation digest in api/http.ts could not be
// computed at all: uploads went out without a nonce and confirmation
// routes answered 409. crypto.getRandomValues stays available in
// insecure contexts, only subtle is gated, so a small self-contained
// SHA-256 is enough to restore the digest.
//
// Kept dependency-free (.mjs) so dashboard/tests can import it under
// plain node --test, same as authFlow.mjs / routerReadiness.mjs.
// Correctness is locked by NIST test vectors in
// dashboard/tests/sha256Fallback.test.mjs.
//
// Memory: the input is already fully materialized by the caller
// (serializeUploadBody holds the exact bytes to send), so this is a
// one-shot API over a Uint8Array; internally it compresses block by
// block straight from the input and only allocates the <=128-byte
// padding tail, i.e. O(1) extra memory regardless of upload size.
// Speed is plain JS (tens of MB/s); acceptable because it only runs
// where subtle is missing, and the bytes still have to be uploaded.

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const INITIAL_STATE = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

/** One SHA-256 compression over the 64 bytes at `offset` in `block`. */
function compress(state, w, block, offset) {
  for (let i = 0; i < 16; i += 1) {
    const j = offset + i * 4;
    w[i] =
      (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
  }
  for (let i = 16; i < 64; i += 1) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
    const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  let [a, b, c, d, e, f, g, h] = state;
  for (let i = 0; i < 64; i += 1) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + s1 + ch + K[i] + w[i]) | 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + maj) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) | 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) | 0;
  }
  state[0] = (state[0] + a) | 0;
  state[1] = (state[1] + b) | 0;
  state[2] = (state[2] + c) | 0;
  state[3] = (state[3] + d) | 0;
  state[4] = (state[4] + e) | 0;
  state[5] = (state[5] + f) | 0;
  state[6] = (state[6] + g) | 0;
  state[7] = (state[7] + h) | 0;
}

/**
 * SHA-256 of `bytes` as lowercase hex, computed in pure JS.
 * Accepts any Uint8Array view (byteOffset is honoured).
 *
 * @param {Uint8Array} bytes
 * @returns {string} 64-char lowercase hex digest
 */
export function sha256Hex(bytes) {
  const state = new Int32Array(INITIAL_STATE);
  const w = new Int32Array(64);
  const length = bytes.byteLength;
  const fullBlocksEnd = length - (length % 64);
  for (let offset = 0; offset < fullBlocksEnd; offset += 64) {
    compress(state, w, bytes, offset);
  }
  // Padding: 0x80, zeros, then the 64-bit big-endian bit length.
  // The remainder is < 64 bytes, so the tail is one or two blocks.
  const remainder = length - fullBlocksEnd;
  const tailLength = remainder < 56 ? 64 : 128;
  const tail = new Uint8Array(tailLength);
  tail.set(bytes.subarray(fullBlocksEnd));
  tail[remainder] = 0x80;
  const bitLengthHigh = Math.floor(length / 0x20000000);
  const bitLengthLow = (length << 3) >>> 0;
  const lengthOffset = tailLength - 8;
  tail[lengthOffset] = bitLengthHigh >>> 24;
  tail[lengthOffset + 1] = bitLengthHigh >>> 16;
  tail[lengthOffset + 2] = bitLengthHigh >>> 8;
  tail[lengthOffset + 3] = bitLengthHigh;
  tail[lengthOffset + 4] = bitLengthLow >>> 24;
  tail[lengthOffset + 5] = bitLengthLow >>> 16;
  tail[lengthOffset + 6] = bitLengthLow >>> 8;
  tail[lengthOffset + 7] = bitLengthLow;
  for (let offset = 0; offset < tailLength; offset += 64) {
    compress(state, w, tail, offset);
  }
  let hex = '';
  for (let i = 0; i < 8; i += 1) {
    hex += (state[i] >>> 0).toString(16).padStart(8, '0');
  }
  return hex;
}

/**
 * SHA-256 hex via crypto.subtle when available, pure-JS fallback
 * otherwise (non-secure context) or when subtle rejects. The result
 * is identical either way, so callers do not branch on the context.
 *
 * @param {Uint8Array} bytes
 * @param {SubtleCrypto | undefined} [subtle] injectable for tests;
 *   defaults to globalThis.crypto?.subtle
 * @returns {Promise<string>} 64-char lowercase hex digest
 */
export async function sha256HexWithFallback(
  bytes,
  subtle = globalThis.crypto?.subtle,
) {
  if (subtle) {
    try {
      const digest = await subtle.digest(
        'SHA-256',
        /** @type {BufferSource} */ (bytes),
      );
      return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fall through to the pure-JS implementation.
    }
  }
  return sha256Hex(bytes);
}
