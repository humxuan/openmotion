import { createDecipheriv, createSign, createVerify, randomBytes } from 'node:crypto';
import { BillingError } from '../errors.ts';
import { normalizePem } from './types.ts';

export function rsaSignSha256Base64(content: string, privateKeyPem: string): string {
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(content, 'utf8');
    signer.end();
    return signer.sign(normalizePem(privateKeyPem), 'base64');
  } catch {
    throw new BillingError('payment_provider_error', 'Payment signing key is invalid or unavailable.', 503);
  }
}

export function rsaVerifySha256Base64(content: string, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(content, 'utf8');
    verifier.end();
    return verifier.verify(normalizePem(publicKeyPem), signatureBase64, 'base64');
  } catch {
    return false;
  }
}

export function randomNonce(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export interface WechatAuthorizationInput {
  method: string;
  /** Path including query string, e.g. `/v3/pay/transactions/native`. */
  pathWithQuery: string;
  body: string;
  mchId: string;
  serialNo: string;
  privateKeyPem: string;
  timestamp?: string;
  nonce?: string;
}

/** Build the `Authorization: WECHATPAY2-SHA256-RSA2048 ...` header for APIv3 requests. */
export function buildWechatAuthorization(input: WechatAuthorizationInput): string {
  const timestamp = input.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? randomNonce(16);
  const message = `${input.method.toUpperCase()}\n${input.pathWithQuery}\n${timestamp}\n${nonce}\n${input.body}\n`;
  const signature = rsaSignSha256Base64(message, input.privateKeyPem);
  return `WECHATPAY2-SHA256-RSA2048 mchid="${input.mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${input.serialNo}"`;
}

export interface WechatSignatureInput {
  timestamp: string;
  nonce: string;
  body: string;
  signature: string;
  publicKeyPem: string;
  now?: Date;
  maxSkewMs?: number;
}

/** Verify a WeChat Pay APIv3 callback signature and reject stale timestamps (anti-replay). */
export function verifyWechatSignature(input: WechatSignatureInput): boolean {
  const timestamp = input.timestamp.trim();
  if (!/^\d{9,13}$/.test(timestamp)) return false;
  const timestampMs = timestamp.length <= 10 ? Number(timestamp) * 1000 : Number(timestamp);
  const now = (input.now ?? new Date()).getTime();
  const maxSkew = input.maxSkewMs ?? 5 * 60_000;
  if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > maxSkew) return false;
  const message = `${timestamp}\n${input.nonce}\n${input.body}\n`;
  return rsaVerifySha256Base64(message, input.signature, input.publicKeyPem);
}

/** Decrypt an APIv3 notification `resource` payload using the merchant APIv3 key. */
export function decryptWechatResource(input: {
  apiV3Key: string;
  ciphertext: string;
  nonce: string;
  associatedData?: string;
}): string {
  try {
    const key = Buffer.from(input.apiV3Key, 'utf8');
    if (key.length !== 32) {
      throw new Error('APIv3 key must be 32 bytes');
    }
    const data = Buffer.from(input.ciphertext, 'base64');
    if (data.length <= 16) throw new Error('ciphertext too short');
    const ciphertext = data.subarray(0, data.length - 16);
    const authTag = data.subarray(data.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(input.nonce, 'utf8'));
    decipher.setAuthTag(authTag);
    decipher.setAAD(Buffer.from(input.associatedData ?? '', 'utf8'));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification could not be decrypted.');
  }
}

/** Build the canonical `k=v&...` string used by Alipay RSA2 signing. */
export function buildAlipaySignContent(
  params: Record<string, string | undefined | null>,
  excludeKeys: readonly string[] = ['sign'],
): string {
  const excluded = new Set(excludeKeys);
  return Object.keys(params)
    .filter(key => !excluded.has(key))
    .filter((key) => {
      const value = params[key];
      return value !== undefined && value !== null && value !== '';
    })
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join('&');
}

export function signAlipayParams(
  params: Record<string, string | undefined | null>,
  privateKeyPem: string,
  excludeKeys: readonly string[] = ['sign'],
): Record<string, string> {
  const content = buildAlipaySignContent(params, excludeKeys);
  const signature = rsaSignSha256Base64(content, privateKeyPem);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  out.sign = signature;
  return out;
}

export function verifyAlipaySignature(
  params: Record<string, string>,
  publicKeyPem: string,
  excludeKeys: readonly string[] = ['sign', 'sign_type'],
): boolean {
  const signature = params.sign;
  if (!signature) return false;
  const content = buildAlipaySignContent(params, excludeKeys);
  return rsaVerifySha256Base64(content, signature, publicKeyPem);
}

/** Extract the raw JSON object of `<method>_response` from an Alipay gateway response body. */
export function extractAlipayResponseNode(rawBody: string, method: string): string | null {
  const key = `"${method.replace(/\./g, '_')}_response"`;
  const keyIndex = rawBody.indexOf(key);
  if (keyIndex < 0) return null;
  const colonIndex = rawBody.indexOf(':', keyIndex + key.length);
  if (colonIndex < 0) return null;
  let start = colonIndex + 1;
  while (start < rawBody.length && /\s/.test(rawBody[start])) start += 1;
  if (rawBody[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < rawBody.length; index += 1) {
    const char = rawBody[index];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (char === '\\') {
        escape = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return rawBody.slice(start, index + 1);
    }
  }
  return null;
}
