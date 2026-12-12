import { z } from "zod";

export const captchaRequiredMessage = "请先完成安全验证。";
export const captchaInvalidMessage = "安全验证无效或已过期，请重新验证。";
export const maxTargetIdLength = 320;

export const zCaptchaScope = z.enum(["auth", "otp-send"]);
export type CaptchaScope = z.infer<typeof zCaptchaScope>;

// Note: Zod types returned by API routes use nullable() rather than optional()
// per docs/CodingStyle.md.
export const zCaptchaChallenge = z.object({
  challengeToken: z.string(),
  salt: z.string(),
  difficulty: z.number().int(),
  expiresAt: z.number(),
});
export type CaptchaChallenge = z.infer<typeof zCaptchaChallenge>;

export const zCaptchaStatus = z.object({
  required: z.boolean(),
  challenge: zCaptchaChallenge.nullable(),
});
export type CaptchaStatus = z.infer<typeof zCaptchaStatus>;

export function isCaptchaErrorMessage(message: unknown): message is string {
  if (typeof message !== "string") {
    return false;
  }
  return (
    message.includes(captchaRequiredMessage) ||
    message.includes(captchaInvalidMessage)
  );
}

// SHA-256 round constants (first 32 bits of the fractional parts of the cube
// roots of the first 64 primes).
const SHA256_K = new Uint32Array([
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

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

const sharedTextEncoder = new TextEncoder();
const scratchSchedule = new Uint32Array(64);

/**
 * Pure TypeScript SHA-256 digest so Proof-of-Work works consistently in all
 * browsers (including non-HTTPS local/LAN environments where `crypto.subtle`
 * is unavailable) without per-hash async Promise overhead.
 */
export function sha256Bytes(input: string): Uint8Array {
  const utf8 = sharedTextEncoder.encode(input);
  const bitLen = utf8.length * 8;
  const totalLen = ((utf8.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(utf8);
  padded[utf8.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = scratchSchedule;

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function countLeadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0) {
      bits += 8;
    } else {
      bits += Math.clz32(byte) - 24;
      break;
    }
  }
  return bits;
}

export function verifyProofOfWork(
  salt: string,
  nonce: string,
  difficulty: number,
): boolean {
  if (!/^\d{1,20}$/.test(nonce) || difficulty < 0 || difficulty > 32) {
    return false;
  }
  const digest = sha256Bytes(`${salt}:${nonce}`);
  return countLeadingZeroBits(digest) >= difficulty;
}

export function formatCaptchaSolution(
  challengeToken: string,
  nonce: string,
): string {
  return `${challengeToken}.${nonce}`;
}

const sha256Init = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
];

/**
 * Returns a fast hasher that computes the first 32-bit word of
 * SHA-256(`${salt}:${nonce}`), or null if the input layout is unsupported.
 *
 * Optimized for the server's 32-hex-char salt: the whole message fits in one
 * 64-byte block, and the first 8 message words (the salt) never change, so
 * the first 8 compression rounds are precomputed once ("midstate"). Per nonce
 * only the nonce bytes are written into a reused buffer, with no allocations
 * besides `String(nonce)`.
 */
export function createPowHasher(
  salt: string,
): ((nonce: string) => number) | null {
  const prefix = sharedTextEncoder.encode(`${salt}:`);
  // Need >= 32 constant bytes for the midstate and room for a 20-digit nonce
  // plus padding (0x80 and the 8-byte length) within one block.
  if (prefix.length < 32 || prefix.length + 20 + 9 > 64) {
    return null;
  }
  const block = new Uint8Array(64);
  block.set(prefix);
  const w = new Uint32Array(64);
  const readWord = (i: number) =>
    ((block[i * 4] << 24) |
      (block[i * 4 + 1] << 16) |
      (block[i * 4 + 2] << 8) |
      block[i * 4 + 3]) >>>
    0;
  for (let i = 0; i < 8; i++) {
    w[i] = readWord(i);
  }

  let [ma, mb, mc, md, me, mf, mg, mh] = sha256Init;
  for (let i = 0; i < 8; i++) {
    const s1 = rotr(me, 6) ^ rotr(me, 11) ^ rotr(me, 25);
    const ch = (me & mf) ^ (~me & mg);
    const temp1 = (mh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
    const s0 = rotr(ma, 2) ^ rotr(ma, 13) ^ rotr(ma, 22);
    const maj = (ma & mb) ^ (ma & mc) ^ (mb & mc);
    mh = mg;
    mg = mf;
    mf = me;
    me = (md + temp1) >>> 0;
    md = mc;
    mc = mb;
    mb = ma;
    ma = (temp1 + ((s0 + maj) >>> 0)) >>> 0;
  }

  return (nonce: string) => {
    const len = prefix.length + nonce.length;
    block.fill(0, prefix.length, 62);
    for (let i = 0; i < nonce.length; i++) {
      block[prefix.length + i] = nonce.charCodeAt(i);
    }
    block[len] = 0x80;
    const bitLen = len * 8;
    block[62] = bitLen >>> 8;
    block[63] = bitLen & 0xff;

    for (let i = 8; i < 16; i++) {
      w[i] = readWord(i);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = ma;
    let b = mb;
    let c = mc;
    let d = md;
    let e = me;
    let f = mf;
    let g = mg;
    let h = mh;
    for (let i = 8; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + ((s0 + maj) >>> 0)) >>> 0;
    }
    return (sha256Init[0] + a) >>> 0;
  };
}

export type SolveCaptchaOptions = {
  /** Max hashes per slice before yielding (also bounded by time budget). */
  chunkSize?: number;
  shouldAbort?: () => boolean;
};

/** Main-thread time budget per slice, roughly one animation frame. */
const solveSliceBudgetMs = 16;
const timeCheckInterval = 1024;

/**
 * Solves a Proof-of-Work challenge in time-budgeted slices so the browser
 * main thread stays responsive during verification. Yielding by elapsed time
 * rather than per fixed iteration count keeps the number of yields (each
 * subject to the browser's >=4ms nested-timer clamp) small.
 */
export async function solveCaptchaChallenge(
  challenge: Pick<CaptchaChallenge, "challengeToken" | "salt" | "difficulty">,
  options?: SolveCaptchaOptions,
): Promise<string> {
  const chunkSize = options?.chunkSize ?? Number.MAX_SAFE_INTEGER;
  const { salt, difficulty } = challenge;
  const fastHasher = difficulty <= 32 ? createPowHasher(salt) : null;
  const isSolution = fastHasher
    ? (candidate: string) => Math.clz32(fastHasher(candidate)) >= difficulty
    : (candidate: string) => verifyProofOfWork(salt, candidate, difficulty);
  let nonce = 0;

  while (true) {
    if (options?.shouldAbort?.()) {
      throw new Error("CAPTCHA_SOLVE_ABORTED");
    }
    const sliceStart = Date.now();
    const end = nonce + chunkSize;
    for (; nonce < end; nonce++) {
      const candidate = String(nonce);
      if (isSolution(candidate)) {
        return formatCaptchaSolution(challenge.challengeToken, candidate);
      }
      if (
        nonce % timeCheckInterval === timeCheckInterval - 1 &&
        Date.now() - sliceStart >= solveSliceBudgetMs
      ) {
        nonce++;
        break;
      }
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}
