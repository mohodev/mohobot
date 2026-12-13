import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { test } from 'node:test'

import { sha256Hex, sha256HexWithFallback } from '../src/utils/sha256.mjs'

// Pure-JS SHA-256 fallback (dashboard/src/utils/sha256.mjs): on plain
// http over a LAN IP there is no crypto.subtle, so the multipart
// confirmation digest in api/http.ts must come from this code and be
// bit-identical to the subtle result, or the server-side digest check
// (src/admin/v1/transport.ts) rejects the nonce binding with 409.

const encoder = new TextEncoder()
const pattern = (length) => {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + length) & 0xff
  return bytes
}
const referenceHex = (bytes) =>
  createHash('sha256').update(bytes).digest('hex')

test('sha256Hex matches the NIST test vectors', () => {
  assert.equal(
    sha256Hex(encoder.encode('')),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  )
  assert.equal(
    sha256Hex(encoder.encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  )
  // 56-byte vector: padding spills into a second block.
  assert.equal(
    sha256Hex(
      encoder.encode(
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'
      )
    ),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  )
  // 1,000,000 x 'a': many-block message.
  assert.equal(
    sha256Hex(new Uint8Array(1_000_000).fill(0x61)),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'
  )
})

test('sha256Hex agrees with node:crypto at padding/block boundaries', () => {
  for (const length of [
    1, 54, 55, 56, 57, 63, 64, 65, 118, 119, 120, 121, 127, 128, 129, 1000,
    65537
  ]) {
    const bytes = pattern(length)
    assert.equal(sha256Hex(bytes), referenceHex(bytes), `length ${length}`)
  }
})

test('sha256Hex honours Uint8Array views with a byteOffset', () => {
  const backing = pattern(300)
  const view = backing.subarray(17, 17 + 200)
  assert.equal(sha256Hex(view), referenceHex(view))
})

test('sha256Hex matches crypto.subtle on a multi-MiB upload-sized input', async () => {
  // One-shot over the already-materialized bytes; internally the
  // implementation compresses block by block with O(1) extra memory,
  // so there is no size cap to test around, only correctness at size.
  const bytes = pattern(5 * 1024 * 1024 + 13)
  const subtleDigest = await webcrypto.subtle.digest('SHA-256', bytes)
  const subtleHex = [...new Uint8Array(subtleDigest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  assert.equal(sha256Hex(bytes), subtleHex)
  assert.equal(sha256Hex(bytes), referenceHex(bytes))
})

test('sha256HexWithFallback uses subtle when present, pure JS otherwise', async () => {
  const bytes = encoder.encode('confirmation digest payload')
  const expected = referenceHex(bytes)

  let subtleCalls = 0
  const countingSubtle = {
    digest: async (algorithm, data) => {
      subtleCalls += 1
      assert.equal(algorithm, 'SHA-256')
      return webcrypto.subtle.digest(algorithm, data)
    }
  }
  assert.equal(await sha256HexWithFallback(bytes, countingSubtle), expected)
  assert.equal(subtleCalls, 1)

  // Non-secure context: no subtle at all.
  assert.equal(await sha256HexWithFallback(bytes, undefined), expected)

  // Subtle present but rejecting: still produce the digest.
  const brokenSubtle = {
    digest: async () => {
      throw new Error('subtle unavailable')
    }
  }
  assert.equal(await sha256HexWithFallback(bytes, brokenSubtle), expected)
})
