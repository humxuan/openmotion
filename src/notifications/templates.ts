import type { NotificationTemplateVars, NotificationType, RenderedEmail } from './types.ts';

export type EmailLocale = 'zh-CN' | 'en';

export function normalizeEmailLocale(locale: string | null | undefined): EmailLocale {
  if (!locale) return 'zh-CN';
  return locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function text(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function formatMoneyMinor(amountMinor: number, currency = 'CNY'): string {
  const amount = (numberValue(amountMinor) / 100).toFixed(2);
  if (currency.toUpperCase() === 'CNY') return `¥${amount}`;
  return `${currency.toUpperCase()} ${amount}`;
}

export function formatCreditCount(credits: number): string {
  const rounded = Math.round(credits * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function formatDate(value: unknown): string {
  const raw = text(value);
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function layout(input: {
  locale: EmailLocale;
  vars: NotificationTemplateVars;
  heading: string;
  intro: string;
  rows: Array<[string, string]>;
  action?: { label: string; url: string };
  footer: string;
}): string {
  const brand = escapeHtml(input.vars.siteName || 'OpenMotion');
  const rows = input.rows
    .filter(([, value]) => value.length > 0)
    .map(([label, value]) => `
      <tr>
        <td style="padding:8px 12px;color:#5b6472;font-size:14px;white-space:nowrap;">${escapeHtml(label)}</td>
        <td style="padding:8px 12px;color:#1f2937;font-size:14px;">${escapeHtml(value)}</td>
      </tr>`)
    .join('');
  const action = input.action
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(input.action.url)}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:#111827;color:#ffffff;text-decoration:none;font-size:14px;">${escapeHtml(input.action.label)}</a></p>`
    : '';
  const support = input.vars.supportEmail
    ? `<p style="margin:8px 0;color:#6b7280;font-size:12px;">${escapeHtml(input.locale === 'zh-CN' ? `如有疑问请联系 ${input.vars.supportEmail}` : `Questions? Contact ${input.vars.supportEmail}`)}</p>`
    : '';
  return `<!doctype html>
<html lang="${input.locale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(input.heading)}</title></head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="padding:20px 24px;border-bottom:1px solid #e5e7eb;font-size:16px;font-weight:600;color:#111827;">${brand}</div>
    <div style="padding:24px;">
      <h1 style="margin:0 0 12px;font-size:18px;color:#111827;">${escapeHtml(input.heading)}</h1>
      <p style="margin:0 0 16px;color:#374151;font-size:14px;line-height:1.6;">${escapeHtml(input.intro)}</p>
      <table style="width:100%;border-collapse:collapse;background:#f9fafb;border-radius:8px;">${rows}</table>
      ${action}
    </div>
    <div style="padding:16px 24px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;line-height:1.6;">
      <p style="margin:0 0 8px;">${escapeHtml(input.footer)}</p>
      ${support}
    </div>
  </div>
</body>
</html>`;
}

function plain(input: {
  heading: string;
  intro: string;
  rows: Array<[string, string]>;
  action?: { label: string; url: string };
  footer: string;
}): string {
  const lines = [input.heading, '', input.intro, ''];
  for (const [label, value] of input.rows) {
    if (value) lines.push(`${label}: ${value}`);
  }
  if (input.action) {
    lines.push('', `${input.action.label}: ${input.action.url}`);
  }
  lines.push('', input.footer);
  return lines.join('\n');
}

const ROLE_LABELS: Record<EmailLocale, Record<string, string>> = {
  'zh-CN': { admin: '管理员', editor: '编辑者', viewer: '查看者', owner: '所有者' },
  en: { admin: 'Admin', editor: 'Editor', viewer: 'Viewer', owner: 'Owner' },
};

function siteUrl(vars: NotificationTemplateVars, path: string): string {
  const origin = (vars.siteOrigin || '').replace(/\/+$/, '');
  return `${origin}${path}`;
}

/**
 * Render one of the six product email templates. Both HTML and plain text are
 * generated from escaped inputs; links are built from `SITE_ORIGIN`.
 */
export function renderEmailTemplate(
  template: NotificationType,
  vars: NotificationTemplateVars,
  localeInput?: string,
): RenderedEmail {
  const locale = normalizeEmailLocale(localeInput);
  const zh = locale === 'zh-CN';
  const siteName = text(vars.siteName, 'OpenMotion');
  const workspaceName = text(vars.workspaceName, zh ? '你的工作区' : 'your workspace');
  const footer = zh
    ? `此邮件由 ${siteName} 自动发送，请勿直接回复。`
    : `This message was sent automatically by ${siteName}. Please do not reply.`;

  switch (template) {
    case 'invitation': {
      const workspace = text(vars.workspaceName, zh ? '工作区' : 'Workspace');
      const inviter = text(vars.inviterName, zh ? '管理员' : 'An administrator');
      const roleKey = text(vars.role, 'editor');
      const role = ROLE_LABELS[locale][roleKey] ?? roleKey;
      const url = text(vars.acceptUrl, siteUrl(vars, '/invitations/accept'));
      const expires = formatDate(vars.expiresAt);
      const heading = zh ? `邀请你加入 ${workspace}` : `You are invited to ${workspace}`;
      const intro = zh
        ? `${inviter} 邀请你以「${role}」身份加入工作区「${workspace}」。请使用下方链接接受邀请。`
        : `${inviter} invited you to join the workspace "${workspace}" as ${role}. Use the link below to accept.`;
      const rows: Array<[string, string]> = zh
        ? [['工作区', workspace], ['角色', role], ['邀请人', inviter], ['有效期至', expires]]
        : [['Workspace', workspace], ['Role', role], ['Invited by', inviter], ['Expires', expires]];
      const action = { label: zh ? '接受邀请' : 'Accept invitation', url };
      const textNote = zh
        ? '此邀请链接仅可使用一次，且必须使用被邀请邮箱的账号登录后接受。'
        : 'This invitation link can be used once and must be accepted while signed in with the invited email address.';
      return {
        subject: zh ? `邀请加入 ${workspace}` : `Invitation to join ${workspace}`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }) + `<!-- ${escapeHtml(textNote)} -->`,
        text: plain({ heading, intro, rows, action, footer: `${textNote}\n\n${footer}` }),
      };
    }
    case 'payment_succeeded': {
      const amount = formatMoneyMinor(numberValue(vars.amountMinor), text(vars.currency, 'CNY'));
      const product = text(vars.productName, zh ? '订阅/积分' : 'Subscription/Credits');
      const orderNo = text(vars.outTradeNo);
      const paidAt = formatDate(vars.paidAt);
      const heading = zh ? '支付成功' : 'Payment received';
      const intro = zh
        ? `你在「${workspaceName}」的订单已支付成功，相关权益已到账。`
        : `Your order for "${workspaceName}" has been paid and fulfilled.`;
      const rows: Array<[string, string]> = zh
        ? [['商品', product], ['订单号', orderNo], ['金额', amount], ['支付时间', paidAt]]
        : [['Item', product], ['Order', orderNo], ['Amount', amount], ['Paid at', paidAt]];
      if (vars.credits !== undefined) {
        rows.push([zh ? '到账积分' : 'Credits added', formatCreditCount(numberValue(vars.credits))]);
      }
      const action = { label: zh ? '查看账单' : 'View billing', url: siteUrl(vars, '/saas') };
      return {
        subject: zh ? `支付成功 · ${product}` : `Payment received · ${product}`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }),
        text: plain({ heading, intro, rows, action, footer }),
      };
    }
    case 'refund_succeeded': {
      const amount = formatMoneyMinor(numberValue(vars.amountMinor), text(vars.currency, 'CNY'));
      const orderNo = text(vars.outTradeNo);
      const refundNo = text(vars.outRefundNo);
      const heading = zh ? '退款已完成' : 'Refund completed';
      const intro = zh
        ? `你在「${workspaceName}」的订单退款已处理完成，款项将按原支付渠道退回。`
        : `Your refund for "${workspaceName}" has been completed and will return via the original payment method.`;
      const rows: Array<[string, string]> = zh
        ? [['订单号', orderNo], ['退款单号', refundNo], ['退款金额', amount], ['处理时间', formatDate(vars.completedAt)]]
        : [['Order', orderNo], ['Refund', refundNo], ['Amount', amount], ['Completed at', formatDate(vars.completedAt)]];
      const action = { label: zh ? '查看账单' : 'View billing', url: siteUrl(vars, '/saas') };
      return {
        subject: zh ? `退款已完成 · ${amount}` : `Refund completed · ${amount}`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }),
        text: plain({ heading, intro, rows, action, footer }),
      };
    }
    case 'renewal_reminder': {
      const plan = text(vars.planName, text(vars.planCode, 'Plan'));
      const periodEnd = formatDate(vars.periodEnd);
      const amount = vars.amountMinor !== undefined ? formatMoneyMinor(numberValue(vars.amountMinor), text(vars.currency, 'CNY')) : '';
      const heading = zh ? '订阅即将到期' : 'Your subscription renews soon';
      const intro = zh
        ? `工作区「${workspaceName}」的「${plan}」套餐将于 ${periodEnd} 到期。` 
        : `The "${plan}" plan for "${workspaceName}" ends on ${periodEnd}.`;
      const rows: Array<[string, string]> = zh
        ? [['套餐', plan], ['到期时间', periodEnd], ...(amount ? [['续费金额', amount] as [string, string]] : [])]
        : [['Plan', plan], ['Period ends', periodEnd], ...(amount ? [['Renewal amount', amount] as [string, string]] : [])];
      const action = { label: zh ? '前往续费' : 'Renew plan', url: text(vars.renewUrl, siteUrl(vars, '/saas')) };
      return {
        subject: zh ? `「${plan}」套餐将于 ${periodEnd} 到期` : `Your "${plan}" plan ends on ${periodEnd}`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }),
        text: plain({ heading, intro, rows, action, footer }),
      };
    }
    case 'credits_low': {
      const available = formatCreditCount(numberValue(vars.availableCredits));
      const threshold = formatCreditCount(numberValue(vars.thresholdCredits));
      const heading = zh ? '积分余额不足提醒' : 'Low credit balance';
      const intro = zh
        ? `工作区「${workspaceName}」的可用积分余额为 ${available}，已低于提醒阈值 ${threshold}。余额为 0 时将无法继续生成或导出。`
        : `The available credit balance for "${workspaceName}" is ${available}, below the ${threshold} threshold. Generation and export are blocked once it reaches 0.`;
      const rows: Array<[string, string]> = zh
        ? [['可用积分', available], ['提醒阈值', threshold]]
        : [['Available credits', available], ['Threshold', threshold]];
      const action = { label: zh ? '充值积分' : 'Add credits', url: text(vars.topUpUrl, siteUrl(vars, '/saas')) };
      return {
        subject: zh ? `积分余额不足：剩余 ${available}` : `Low credit balance: ${available} left`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }),
        text: plain({ heading, intro, rows, action, footer }),
      };
    }
    case 'credit_expiry': {
      const credits = formatCreditCount(numberValue(vars.credits));
      const expiresAt = formatDate(vars.expiresAt);
      const daysLeft = Math.max(0, Math.round(numberValue(vars.daysLeft)));
      const heading = zh ? '积分即将到期' : 'Credits expiring soon';
      const intro = zh
        ? `工作区「${workspaceName}」有 ${credits} 积分将于 ${expiresAt} 到期（剩余约 ${daysLeft} 天），请及时使用。`
        : `${credits} credits in "${workspaceName}" will expire on ${expiresAt} (about ${daysLeft} day(s) left). Use them soon.`;
      const rows: Array<[string, string]> = zh
        ? [['即将到期积分', credits], ['到期时间', expiresAt], ['剩余天数', String(daysLeft)]]
        : [['Expiring credits', credits], ['Expires at', expiresAt], ['Days left', String(daysLeft)]];
      const action = { label: zh ? '前往使用' : 'Go to workspace', url: text(vars.topUpUrl, siteUrl(vars, '/saas')) };
      return {
        subject: zh ? `${credits} 积分将于 ${expiresAt} 到期` : `${credits} credits expire on ${expiresAt}`,
        html: layout({ locale, vars, heading, intro, rows, action, footer }),
        text: plain({ heading, intro, rows, action, footer }),
      };
    }
    default: {
      // Unknown template at runtime: fail closed with a minimal generic message.
      const heading = zh ? '通知' : 'Notification';
      return {
        subject: heading,
        html: layout({ locale, vars, heading, intro: heading, rows: [], footer }),
        text: plain({ heading, intro: heading, rows: [], footer }),
      };
    }
  }
}
