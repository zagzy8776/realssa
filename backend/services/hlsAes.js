/**
 * hlsAes — key-less decryption for AES-128 HLS streams.
 *
 * Many IPTV CDNs wrap every segment in AES-128-CBC and advertise the key via
 *   #EXT-X-KEY:METHOD=AES-128,URI="http://host/drm/license.key",IV=0x<32 hex>
 * The "license" is just 16 raw bytes served over plain HTTP — no DRM server,
 * no signed token, no player license exchange. We fetch those 16 bytes,
 * decrypt the segment ourselves and hand **plain MPEG-TS** to the player.
 *
 * Result: the player never needs to resolve a key (a weak/missing key host,
 * a CORS-blocked key, or a bad `IV` in the manifest can no longer stall
 * playback). Both the playlist (key line stripped) and the segments
 * (decrypted bytes) are produced by our own proxy.
 */

const crypto = require('crypto');
const axios = require('axios');

const KEY_FETCH_TIMEOUT_MS = 12000;
const KEY_CACHE_TTL_MS = 30 * 60 * 1000;   // keys are stable for a channel lifetime
const KEY_CACHE_MAX = 200;

const _keyCache = new Map(); // keyUri -> { key: Buffer, at: number }

/** Build the 128-bit big-endian IV from a media sequence number (RFC 8216). */
function ivFromSequence(seq) {
  const buf = Buffer.alloc(16, 0);
  // JS numbers are exact up to 2^53; sequences are tiny in practice.
  let n = Number(seq) || 0;
  for (let i = 15; i >= 0 && n > 0; i--) {
    buf[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return buf;
}

/** Parse an `#EXT-X-KEY:` tag line into { method, uri, iv, keyFormat }. */
function parseKeyTag(line) {
  const attrs = {};
  const body = line.replace(/^#EXT-X-KEY:/i, '');
  // Attribute list: NAME=value or NAME="value"
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1].toUpperCase();
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[name] = value;
  }
  return {
    method: (attrs.METHOD || '').toUpperCase(),
    uri: attrs.URI || null,
    iv: attrs.IV || null,
    keyFormat: attrs.KEYFORMAT || null,
  };
}

async function fetchKey(keyUri) {
  const cached = _keyCache.get(keyUri);
  if (cached && Date.now() - cached.at < KEY_CACHE_TTL_MS) return cached.key;

  const res = await axios.get(keyUri, {
    responseType: 'arraybuffer',
    timeout: KEY_FETCH_TIMEOUT_MS,
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': '*/*',
      // Some key hosts only answer when the request looks like it came from a player.
      'Referer': keyUri,
    },
  });

  const key = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data);
  if (key.length < 16) throw new Error(`key too short (${key.length} bytes)`);

  _keyCache.set(keyUri, { key: key.subarray(0, 16), at: Date.now() });
  if (_keyCache.size > KEY_CACHE_MAX) {
    // drop the oldest entry
    const first = _keyCache.keys().next().value;
    if (first !== undefined) _keyCache.delete(first);
  }
  return _keyCache.get(keyUri).key;
}

/** AES-128-CBC decrypt with PKCS#7 padding. Falls back to a padded decrypt
 *  when the upstream emitted a non-padded stream. */
function decryptSegment(buffer, key, iv) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  decipher.setAutoPadding(true);
  try {
    return Buffer.concat([decipher.update(buffer), decipher.final()]);
  } catch (_) {
    // Some CDNs use zero-padding / no padding — decrypt raw and trim.
    const raw = crypto.createDecipheriv('aes-128-cbc', key, iv);
    raw.setAutoPadding(false);
    return Buffer.concat([raw.update(buffer), raw.final()]);
  }
}

function toHex(buf) {
  return buf.toString('hex');
}

module.exports = {
  parseKeyTag,
  fetchKey,
  decryptSegment,
  ivFromSequence,
  toHex,
  _keyCache,
  KEY_FETCH_TIMEOUT_MS,
};
