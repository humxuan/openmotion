import { inflateRawSync } from 'node:zlib';
import { minorFromYuan, type ProviderBillRow } from './types.ts';

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = '';
  };
  const pushRow = () => {
    pushField();
    if (row.some(cell => cell.trim() !== '')) rows.push(row);
    row = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      pushField();
    } else if (char === '\n') {
      pushRow();
    } else if (char === '\r') {
      // ignore CR
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) pushRow();
  return rows;
}

function findColumn(header: string[], inclusions: string[], exclusions: string[] = []): number {
  return header.findIndex((cell) => {
    const value = cell.trim();
    return inclusions.some(needle => value.includes(needle))
      && exclusions.every(needle => !value.includes(needle));
  });
}

function parseChinaDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/\//g, '-');
  if (!trimmed) return undefined;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}+08:00`
    : trimmed;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Parse WeChat Pay `tradebill` CSV into normalized payment/refund rows.
 * Column order follows the official bill layout; columns are located by header text.
 */
export function parseWechatBillCsv(csv: string): ProviderBillRow[] {
  const rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
  if (rows.length === 0) return [];
  const headerIndex = rows.findIndex(row => row.some(cell => cell.includes('商户订单号')));
  if (headerIndex < 0) return [];
  const header = rows[headerIndex];
  const tradeTime = findColumn(header, ['交易时间']);
  const orderNo = findColumn(header, ['商户订单号']);
  const providerNo = findColumn(header, ['微信订单号']);
  const status = findColumn(header, ['交易状态']);
  const orderAmount = findColumn(header, ['订单金额'], ['退款']);
  const refundNo = findColumn(header, ['商户退款单号']);
  const refundAmount = findColumn(header, ['退款金额'], ['充值券']);
  const result: ProviderBillRow[] = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const outTradeNo = orderNo >= 0 ? row[orderNo]?.trim() : undefined;
    if (!outTradeNo || outTradeNo.startsWith('总')) continue;
    const refundNoValue = refundNo >= 0 ? row[refundNo]?.trim() : undefined;
    const refundAmountRaw = refundAmount >= 0 ? row[refundAmount]?.trim() : undefined;
    if (refundNoValue && refundAmountRaw) {
      const amount = minorFromYuan(refundAmountRaw);
      if (amount !== null && amount > 0) {
        result.push({
          outTradeNo,
          outRefundNo: refundNoValue,
          ...(providerNo >= 0 && row[providerNo]?.trim() ? { providerTradeNo: row[providerNo].trim() } : {}),
          type: 'refund',
          amountMinor: amount,
          status: 'refunded',
          ...(tradeTime >= 0 ? { occurredAt: parseChinaDate(row[tradeTime]) } : {}),
        } as ProviderBillRow);
      }
      continue;
    }
    const amountRaw = orderAmount >= 0 ? row[orderAmount]?.trim() : undefined;
    const amount = amountRaw ? minorFromYuan(amountRaw) : null;
    if (amount === null || amount <= 0) continue;
    const rawStatus = status >= 0 ? row[status]?.trim() : undefined;
    result.push({
      outTradeNo,
      ...(providerNo >= 0 && row[providerNo]?.trim() ? { providerTradeNo: row[providerNo].trim() } : {}),
      type: 'payment',
      amountMinor: amount,
      status: rawStatus && rawStatus.includes('成功') ? 'paid' : rawStatus ?? 'paid',
      ...(tradeTime >= 0 ? { occurredAt: parseChinaDate(row[tradeTime]) } : {}),
    });
  }
  return result;
}

/**
 * Parse an Alipay trade bill CSV (columns located by header text). Refund rows
 * are recognized by a refund batch/request number column or a negative amount.
 */
export function parseAlipayBillCsv(csv: string): ProviderBillRow[] {
  const rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
  const headerIndex = rows.findIndex(row => row.some(cell => cell.includes('商户订单号')));
  if (headerIndex < 0) return [];
  const header = rows[headerIndex];
  const orderNo = findColumn(header, ['商户订单号']);
  const providerNo = findColumn(header, ['支付宝交易号']);
  const amount = findColumn(header, ['订单金额'], ['退款']);
  const refundAmount = findColumn(header, ['退款金额']);
  const refundNo = findColumn(header, ['退款批次号', '退款请求号']);
  const occurred = findColumn(header, ['完成时间', '创建时间']);
  const businessType = findColumn(header, ['业务类型']);
  const result: ProviderBillRow[] = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const outTradeNo = orderNo >= 0 ? row[orderNo]?.trim() : undefined;
    if (!outTradeNo || outTradeNo.startsWith('#')) continue;
    const refundNoValue = refundNo >= 0 ? row[refundNo]?.trim() : undefined;
    const isRefund = (businessType >= 0 && (row[businessType] ?? '').includes('退款')) || Boolean(refundNoValue);
    if (isRefund && refundNoValue) {
      const raw = refundAmount >= 0 ? row[refundAmount]?.trim() : amount >= 0 ? row[amount]?.trim() : undefined;
      const parsed = raw ? minorFromYuan(raw.replace(/^-/, '')) : null;
      if (parsed !== null && parsed > 0) {
        result.push({
          outTradeNo,
          outRefundNo: refundNoValue,
          type: 'refund',
          amountMinor: parsed,
          status: 'refunded',
          ...(occurred >= 0 ? { occurredAt: parseChinaDate(row[occurred]) } : {}),
        });
      }
      continue;
    }
    const rawAmount = amount >= 0 ? row[amount]?.trim() : undefined;
    const parsed = rawAmount ? minorFromYuan(rawAmount) : null;
    if (parsed === null) continue;
    result.push({
      outTradeNo,
      ...(providerNo >= 0 && row[providerNo]?.trim() ? { providerTradeNo: row[providerNo].trim() } : {}),
      type: parsed < 0 ? 'refund' : 'payment',
      amountMinor: Math.abs(parsed),
      status: parsed < 0 ? 'refunded' : 'paid',
      ...(occurred >= 0 ? { occurredAt: parseChinaDate(row[occurred]) } : {}),
    });
  }
  return result;
}

/** Decode Chinese bill CSV bytes: prefer UTF-8 when valid, otherwise fall back to GBK. */
export function decodeBillCsvBytes(bytes: Buffer): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(bytes);
  } catch {
    return utf8;
  }
}

/** Extract the first `.csv` entry from a ZIP archive (Alipay bill downloads). */
export function extractCsvFromZip(buffer: Buffer): string | null {
  // End of central directory record.
  let eocd = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) return null;
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let entry = 0; entry < entryCount && offset + 46 <= buffer.length; entry += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name.toLowerCase().endsWith('.csv') && localOffset + 30 <= buffer.length) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(dataStart, dataStart + compressedSize);
      let raw: Buffer;
      if (method === 0) {
        raw = data;
      } else if (method === 8) {
        raw = inflateRawSync(data);
      } else {
        return null;
      }
      return decodeBillCsvBytes(raw);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}
