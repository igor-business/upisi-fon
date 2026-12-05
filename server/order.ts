/**
 * POST /api/order – receives an application from the order dialog, checks it again, emails it to
 * the team and sends the applicant (first student) a confirmation, both through Resend. Runs in the Cloudflare Worker (worker/index.ts) and, during
 * `npm run dev`, inside Vite (vite.config.ts).
 *
 * Environment variables (Cloudflare: Worker → Settings → Variables and Secrets; locally: .env.local):
 * - RESEND_API_KEY    Resend API key (permission "Sending access" is enough). Store it as a secret.
 * - ORDER_EMAIL_TO    Who receives the applications, comma separated.
 * - ORDER_EMAIL_FROM  Optional sender on the domain verified in Resend,
 *                     default "UpišiFON prijave <prijave@upisifon.rs>".
 *
 * Without RESEND_API_KEY, `npm run dev` only prints the email in the terminal.
 *
 * Imports from src/ end in .js, the form ES modules expect after bundling.
 */
import { PRODUCTS, TIER_STUDENT_LIMITS } from '../src/constants/products.js';
import type { OrderRequest, OrderStudent, PricingTier, ProductId } from '../src/types/index.js';
import { CONTACT, SITE_URL } from '../src/constants/company.js';
import { EMAIL_PATTERN, PHONE_PATTERN, normalizePhone } from '../src/utils/validation.js';

/** Product and tier names as shown on the site (sr/common.json: pricing.products / pricing.tiers). */
const PRODUCT_NAMES: Record<ProductId, string> = {
  fullPrep: 'Kompletna priprema',
  mockExams: 'Paket probnih prijemnih',
  summerSchool: 'Summer School',
};

const TIER_NAMES: Record<PricingTier, string> = {
  individual: 'Individualno',
  group3: 'Grupa 3–4',
  group5: 'Grupa 5+',
};

/** Larger requests are refused before parsing (a full group of 30 students is about 4 KB). */
const MAX_BODY_BYTES = 20_000;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_PROMO_LENGTH = 50;

/** At most this many applications per IP address in the time window (per function instance). */
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const recentRequests = new Map<string, number[]>();

const RESEND_TIMEOUT_MS = 10_000;
const DEFAULT_FROM = 'UpišiFON prijave <prijave@upisifon.rs>';

/** An application that passed every check, with the prices worked out on the server. */
interface CheckedOrder {
  product: ProductId;
  tier: PricingTier;
  students: OrderStudent[];
  promoCode: string;
  pricePerStudent: number;
  total: number;
}

/** Variables the handler reads; on Cloudflare they come from the Worker's env, locally from .env.local. */
export interface OrderEnv {
  RESEND_API_KEY?: string;
  ORDER_EMAIL_TO?: string;
  ORDER_EMAIL_FROM?: string;
  /** Set by `npm run dev` when there is no API key: the email is printed instead of sent. */
  ORDER_DRY_RUN?: string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function isRateLimited(ip: string, now: number): boolean {
  const recent = (recentRequests.get(ip) ?? []).filter((time) => now - time < RATE_WINDOW_MS);
  const limited = recent.length >= RATE_LIMIT;
  if (!limited) {
    recent.push(now);
  }
  recentRequests.set(ip, recent);
  return limited;
}

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * Repeats the checks of the form (they can be skipped by calling the endpoint directly) and takes
 * the prices from the product configuration, never from the request. Returns null when invalid.
 */
function checkOrder(data: unknown): CheckedOrder | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const { product, tier, students, promoCode } = data as Record<string, unknown>;

  if (!isString(product) || !Object.hasOwn(PRODUCTS, product)) {
    return null;
  }
  const config = PRODUCTS[product as ProductId];
  if (!isString(tier) || !Object.hasOwn(TIER_STUDENT_LIMITS, tier)) {
    return null;
  }
  const pricePerStudent = config.prices[tier as PricingTier];
  if (pricePerStudent === undefined) {
    return null;
  }

  const limits = TIER_STUDENT_LIMITS[tier as PricingTier];
  if (!Array.isArray(students) || students.length < limits.min || students.length > limits.max) {
    return null;
  }

  const seenEmails = new Set<string>();
  const checkedStudents: OrderStudent[] = [];
  for (const student of students as unknown[]) {
    if (typeof student !== 'object' || student === null) {
      return null;
    }
    const { name, phone, email } = student as Record<string, unknown>;
    if (!isString(name) || !isString(phone) || !isString(email)) {
      return null;
    }
    const cleanName = name.trim().replace(/\s+/g, ' ');
    const cleanPhone = phone.trim();
    const cleanEmail = email.trim();
    const emailKey = cleanEmail.toLowerCase();

    if (
      cleanName.split(' ').length < 2 ||
      cleanName.length > MAX_NAME_LENGTH ||
      !PHONE_PATTERN.test(normalizePhone(cleanPhone)) ||
      cleanEmail.length > MAX_EMAIL_LENGTH ||
      !EMAIL_PATTERN.test(emailKey) ||
      seenEmails.has(emailKey)
    ) {
      return null;
    }
    seenEmails.add(emailKey);
    checkedStudents.push({ name: cleanName, phone: cleanPhone, email: cleanEmail });
  }

  if (promoCode !== undefined && (!isString(promoCode) || promoCode.length > MAX_PROMO_LENGTH)) {
    return null;
  }

  return {
    product: product as ProductId,
    tier: tier as PricingTier,
    students: checkedStudents,
    promoCode: isString(promoCode) ? promoCode.trim() : '',
    pricePerStudent,
    total: pricePerStudent * checkedStudents.length,
  };
}

/** 29500 -> "29.500 RSD" (same format as on the site). */
const formatPrice = (amount: number) => `${amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')} RSD`;

/** Escapes text placed into the HTML email, so what the user typed can never become markup. */
const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

/** One message for Resend: recipients, content and where replies go. */
interface Email {
  to: string[];
  subject: string;
  text: string;
  html: string;
  replyTo: string;
}

const CELL = 'padding:6px 12px;border-bottom:1px solid #e2def0;';
const MUTED = '#6b6b80';

/** Label/value rows describing the order. The confirmation leaves out rows that say nothing. */
function summaryRows(order: CheckedOrder, compact: boolean): [string, string][] {
  const count = order.students.length;
  const rows: [string, string][] = [
    ['Paket', PRODUCT_NAMES[order.product]],
    ['Način prijave', TIER_NAMES[order.tier]],
  ];
  if (!compact || count > 1) {
    rows.push(['Broj polaznika', String(count)]);
  }
  rows.push(['Cena po polazniku', formatPrice(order.pricePerStudent)], ['Ukupno', formatPrice(order.total)]);
  if (!compact || order.promoCode) {
    rows.push(['Promo kod', order.promoCode || '–']);
  }
  return rows;
}

const summaryTableHtml = (rows: [string, string][]) => `<table style="border-collapse:collapse;width:100%;margin-bottom:24px;">
${rows
  .map(
    ([label, value]) =>
      `<tr><td style="${CELL}color:${MUTED};width:40%;">${escapeHtml(label)}</td><td style="${CELL}font-weight:bold;">${escapeHtml(value)}</td></tr>`,
  )
  .join('\n')}
</table>`;

/** Students as a table; the team's copy links the phone numbers and addresses. */
function studentsTableHtml(students: OrderStudent[], withLinks: boolean): string {
  const phone = (s: OrderStudent) =>
    withLinks ? `<a href="tel:${escapeHtml(normalizePhone(s.phone))}">${escapeHtml(s.phone)}</a>` : escapeHtml(s.phone);
  const email = (s: OrderStudent) =>
    withLinks ? `<a href="mailto:${escapeHtml(s.email)}">${escapeHtml(s.email)}</a>` : escapeHtml(s.email);
  const head = ['#', 'Ime i prezime', 'Telefon', 'Email']
    .map((title) => `<th style="${CELL}text-align:left;">${title}</th>`)
    .join('');
  return `<table style="border-collapse:collapse;width:100%;">
<tr>${head}</tr>
${students
  .map(
    (s, i) =>
      `<tr><td style="${CELL}">${i + 1}</td><td style="${CELL}">${escapeHtml(s.name)}</td><td style="${CELL}">${phone(s)}</td><td style="${CELL}">${email(s)}</td></tr>`,
  )
  .join('\n')}
</table>`;
}

/** The shared frame of both emails (brand colors of the site). */
const emailLayout = (content: string) => `<!doctype html>
<html lang="sr"><body style="margin:0;padding:24px;background:#fff4f9;font-family:Arial,sans-serif;color:#1e1b2e;">
<div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px;">
${content}
</div>
</body></html>`;

const studentsText = (students: OrderStudent[]) =>
  students.map((s, i) => `${i + 1}. ${s.name}, ${s.phone}, ${s.email}`);

/** The application for the team. Replies go to the first student. */
function buildTeamEmail(order: CheckedOrder, sentAt: Date, to: string[]): Email {
  const productName = PRODUCT_NAMES[order.product];
  const count = order.students.length;
  const subject = `Nova prijava: ${productName} (${TIER_NAMES[order.tier]}${count > 1 ? `, ${count} polaznika` : ''})`;
  const date = sentAt.toLocaleString('sr-Latn-RS', { timeZone: 'Europe/Belgrade' });
  const rows = summaryRows(order, false);

  const text = [
    subject,
    '',
    ...rows.map(([label, value]) => `${label}: ${value}`),
    '',
    'Polaznici:',
    ...studentsText(order.students),
    '',
    `Prijava sa sajta upisifon.rs, ${date}.`,
    'Odgovor na ovaj mejl ide prvom polazniku. Polaznik je dobio i potvrdu prijave na svoj mejl.',
  ].join('\n');

  const html = emailLayout(`<h2 style="margin:0 0 16px;color:#df0275;">${escapeHtml(subject)}</h2>
${summaryTableHtml(rows)}
<h3 style="margin:0 0 8px;">Polaznici</h3>
${studentsTableHtml(order.students, true)}
<p style="margin:24px 0 0;color:${MUTED};font-size:13px;">Prijava sa sajta upisifon.rs, ${escapeHtml(date)}. Odgovor na ovaj mejl ide prvom polazniku. Polaznik je dobio i potvrdu prijave na svoj mejl.</p>`);

  return { to, subject, text, html, replyTo: order.students[0].email };
}

/** Confirmation for the person who filled in the form (the first student). Replies go to the team. */
function buildConfirmationEmail(order: CheckedOrder): Email {
  const productName = PRODUCT_NAMES[order.product];
  const applicant = order.students[0];
  const isGroup = order.students.length > 1;
  const subject = `Primili smo tvoju prijavu – ${productName}`;
  const rows = summaryRows(order, true);

  const intro =
    'Prijava je uspešno primljena, a neko iz našeg tima će te kontaktirati u najkraćem mogućem roku sa svim detaljima.';
  const promoNote = order.promoCode
    ? 'Popust po promo kodu obračunavamo kada te kontaktiramo, pa nije uračunat u ukupnu cenu.'
    : '';
  const studentsHeading = isGroup ? 'Polaznici' : 'Tvoji podaci';
  const help = `Ako primetiš grešku u podacima ili imaš pitanje, pozovi nas na ${CONTACT.phone}.`;
  const signature = 'UpišiFON tim';
  const footer = `Ovaj mejl je poslat jer je na sajtu ${SITE_URL.replace('https://', '')} popunjena prijava sa ovom email adresom.`;

  const text = [
    intro,
    '',
    'Podaci iz prijave:',
    ...rows.map(([label, value]) => `${label}: ${value}`),
    ...(promoNote ? [promoNote] : []),
    '',
    `${studentsHeading}:`,
    ...studentsText(order.students),
    '',
    help,
    '',
    signature,
    '',
    '—',
    footer,
  ].join('\n');

  const paragraph = (content: string, extra = '') => `<p style="margin:0 0 16px;line-height:1.5;${extra}">${content}</p>`;
  const html = emailLayout(`<h2 style="margin:0 0 16px;color:#df0275;">Prijava je primljena</h2>
${paragraph(escapeHtml(intro))}
<h3 style="margin:24px 0 8px;">Podaci iz prijave</h3>
${summaryTableHtml(rows)}
${promoNote ? paragraph(escapeHtml(promoNote), `margin-top:-12px;color:${MUTED};font-size:13px;`) : ''}
<h3 style="margin:0 0 8px;">${studentsHeading}</h3>
${studentsTableHtml(order.students, false)}
<p style="margin:24px 0 16px;line-height:1.5;">${escapeHtml(help)}</p>
${paragraph(escapeHtml(signature))}
<p style="margin:24px 0 0;color:${MUTED};font-size:12px;">${escapeHtml(footer)}</p>`);

  return { to: [applicant.email], subject, text, html, replyTo: CONTACT.email };
}

interface ResendConfig {
  apiKey: string;
  /** Team addresses that receive the applications. */
  to: string[];
  from: string;
}

function readResendConfig(env: OrderEnv): ResendConfig | null {
  const { RESEND_API_KEY, ORDER_EMAIL_TO, ORDER_EMAIL_FROM } = env;
  const to = (ORDER_EMAIL_TO ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
  if (!RESEND_API_KEY || to.length === 0) {
    return null;
  }
  return { apiKey: RESEND_API_KEY, to, from: ORDER_EMAIL_FROM || DEFAULT_FROM };
}

/** Sends one email through Resend's HTTP API (no SDK needed). Each recipient counts as one email. */
async function sendWithResend(config: ResendConfig, email: Email): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: config.from,
      to: email.to,
      subject: email.subject,
      text: email.text,
      html: email.html,
      reply_to: email.replyTo,
    }),
    signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Resend responded ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
}

export async function handleOrder(request: Request, env: OrderEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { Allow: 'POST' } });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return json({ error: 'too_large' }, 413);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: 'invalid' }, 400);
  }

  // Honeypot: a field people never see. Bots that fill it in get a normal answer, but nothing is sent.
  const honeypot = (data as Partial<OrderRequest> | null)?.website;
  if (isString(honeypot) && honeypot.trim() !== '') {
    return json({ ok: true });
  }

  // Cloudflare always sets the visitor's address; it is missing only in local development (no limit there).
  const ip =
    request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (ip && isRateLimited(ip, Date.now())) {
    return json({ error: 'too_many_requests' }, 429);
  }

  const order = checkOrder(data);
  if (!order) {
    return json({ error: 'invalid' }, 400);
  }

  const config = readResendConfig(env);
  const teamEmail = buildTeamEmail(order, new Date(), config?.to ?? []);
  const confirmation = buildConfirmationEmail(order);
  if (!config) {
    if (env.ORDER_DRY_RUN === '1') {
      console.info(
        `[api/order] Resend is not configured, so the emails are only printed:\n\n${teamEmail.text}\n\n` +
          `--- Potvrda za ${confirmation.to[0]} ---\n\n${confirmation.text}\n`,
      );
      return json({ ok: true });
    }
    console.error('[api/order] Missing RESEND_API_KEY or ORDER_EMAIL_TO.');
    return json({ error: 'not_configured' }, 500);
  }

  try {
    await sendWithResend(config, teamEmail);
  } catch (error) {
    console.error('[api/order] Sending failed:', error);
    return json({ error: 'send_failed' }, 502);
  }

  // The team already has the application, so a failed confirmation is only logged, never an error.
  try {
    await sendWithResend(config, confirmation);
  } catch (error) {
    console.error('[api/order] Confirmation email failed:', error);
  }
  return json({ ok: true });
}
