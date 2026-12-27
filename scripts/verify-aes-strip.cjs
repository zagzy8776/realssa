// Quick harness: exercise the AES-128 KEY-REWRITE flow against a real IPTV
// playlist (no Express needed).
//
// Mirrors server.js rewritePlaylist(): the #EXT-X-KEY URI is rewritten to our
// own /api/sports/proxy-key endpoint (METHOD + IV kept verbatim). The player
// then fetches the 16-byte key from us and decrypts natively.
const axios = require('axios');
const hlsAes = require('../backend/services/hlsAes');

function absoluteUrl(base, ref) { try { return new URL(ref, base).toString(); } catch (_) { return ref; } }

(async () => {
  const target = 'http://103.175.73.12:8080/live/151/151_0.m3u8';
  const origin = 'https://api.realssanews.com.ng';
  const res = await axios.get(target, { responseType: 'text', timeout: 20000 });
  const lines = res.data.split('\n').map(l => l.replace(/\r$/, ''));

  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#EXT-X-KEY:/i.test(trimmed)) {
      const tag = hlsAes.parseKeyTag(trimmed);
      const keyUri = absoluteUrl(target, tag.uri);
      const proxiedKeyUri = `${origin}/api/sports/proxy-key?url=${encodeURIComponent(keyUri)}`;
      out.push(`#EXT-X-KEY:METHOD=AES-128,URI="${proxiedKeyUri}"${tag.iv ? `,IV=${tag.iv}` : ''}`);
      continue;
    }
    if (trimmed.startsWith('#')) { out.push(line); continue; }
    out.push(`${origin}/api/sports/proxy-stream?url=${encodeURIComponent(absoluteUrl(target, trimmed))}`);
  }

  console.log('rewritten playlist:');
  console.log(out.join('\n'));

  // ── Now simulate the PLAYER: read the KEY tag, fetch the key from our proxy
  //    (here: directly from the key host) and decrypt a segment natively.
  const keyLine = out.find(l => l.startsWith('#EXT-X-KEY'));
  const keyTag = hlsAes.parseKeyTag(keyLine);
  const originalKeyUri = decodeURIComponent(keyTag.uri.match(/url=([^&]+)/)[1]);
  const key = await hlsAes.fetchKey(originalKeyUri);

  const segLine = out.find(l => l.includes('/proxy-stream?url='));
  const segUrl = decodeURIComponent(segLine.match(/url=([^&]+)/)[1]);
  const segRes = await axios.get(segUrl, { responseType: 'arraybuffer', timeout: 45000 });
  const enc = Buffer.from(segRes.data);

  const iv = Buffer.from(keyTag.iv.slice(2), 'hex');
  const plain = hlsAes.decryptSegment(enc, key, iv);

  console.log('key bytes:', key.length);
  console.log('encrypted first bytes:', [...enc.slice(0, 4)].join(','), 'len', enc.length);
  console.log('player-side decrypt first bytes:', [...plain.slice(0, 4)].join(','), 'len', plain.length);
  console.log('PLAYABLE PLAIN TS?', plain[0] === 0x47);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
