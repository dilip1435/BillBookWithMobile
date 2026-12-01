import { z } from 'zod';
import { GST_STATES, isValidGstin, isValidPan } from '../../shared/gstin.ts';
import { isEmail, normalizeMobile } from '../../shared/identity.ts';

const stateCode = z.string().refine((c) => c in GST_STATES, 'Unknown GST state code');
const optionalGstin = z.string().trim().toUpperCase().refine((g) => g === '' || isValidGstin(g), 'Invalid GSTIN');
const optionalPan = z.string().trim().toUpperCase().refine((p) => p === '' || isValidPan(p), 'Invalid PAN');
const mobile = z.string().trim().regex(/^([0-9+\-\s]{6,16})?$/, 'Invalid mobile number');
const text = (max = 500) => z.string().trim().max(max);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(d)), 'Invalid date');
// GST rule 46: invoice number is at most 16 characters of letters, digits, "/" and "-".
const docNumber = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9/-]{0,15}$/, 'Up to 16 characters: letters, digits, "/" and "-"');

export const loginSchema = z.object({ username: z.string().min(1).max(254), password: z.string().min(1).max(200) }); // `username` may be a username, email or mobile
export const changePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(10, 'Use at least 10 characters').max(200),
});

const otpCode = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code');
const emailAddress = z.string().trim().refine(isEmail, 'Enter a valid email address');
export const forgotSchema = z.object({ identifier: z.string().trim().min(1, 'Enter your username, email or mobile').max(254) });
export const resetSchema = z.object({
  identifier: z.string().trim().min(1).max(254),
  code: otpCode,
  new_password: z.string().min(10, 'Use at least 10 characters').max(200),
});
export const profileSchema = z.object({
  username: z.string().trim().regex(/^[A-Za-z0-9._-]{3,40}$/, '3–40 characters: letters, digits, "." "_" "-"')
    .refine((u) => normalizeMobile(u) === null, 'Use the mobile field for a phone number'),
  mobile: z.string().trim().refine((v) => v === '' || normalizeMobile(v) !== null, 'Enter a valid 10-digit Indian mobile number')
    .transform((v) => (v === '' ? null : normalizeMobile(v))),
});
export const emailStartSchema = z.object({ email: emailAddress, current_password: z.string().min(1) });
export const emailVerifySchema = z.object({ code: otpCode });
export const emailRemoveSchema = z.object({ current_password: z.string().min(1) });
export const smtpSchema = z.object({
  host: z.string().trim().min(1, 'Required').max(200),
  port: z.coerce.number().int().min(1).max(65535),
  secure: z.boolean(), // true: SSL/TLS from the start (port 465); false: STARTTLS (port 587)
  user: z.string().trim().max(200),
  password: z.string().max(500).optional(), // omitted = keep the saved one
  from_email: emailAddress,
  from_name: z.string().trim().max(100).default('BillBook'),
});
export const smtpTestSchema = z.object({ to: emailAddress.optional() });

export const companySchema = z
  .object({
    business_name: text(200).min(1),
    address: text(1000),
    state_code: stateCode,
    gstin: optionalGstin,
    pan: optionalPan,
    mobile,
    email: z.string().trim().email().or(z.literal('')),
    bank_account_name: text(200),
    bank_name: text(200),
    bank_account_no: text(40),
    bank_ifsc: z.string().trim().toUpperCase().regex(/^([A-Z]{4}0[A-Z0-9]{6})?$/, 'Invalid IFSC'),
    default_terms: text(3000),
  })
  .refine((c) => !c.gstin || c.gstin.slice(0, 2) === c.state_code, { path: ['gstin'], message: 'GSTIN state code must match state' });

export const clientSchema = z
  .object({
    name: text(200).min(1),
    billing_address: text(1000),
    shipping_same_as_billing: z.boolean().default(true),
    shipping_address: text(1000).default(''),
    gstin: optionalGstin.default(''),
    pan: optionalPan.default(''),
    mobile: mobile.default(''),
    state_code: stateCode,
    is_active: z.boolean().default(true),
  })
  .refine((c) => !c.gstin || c.gstin.slice(0, 2) === c.state_code, { path: ['gstin'], message: 'GSTIN state code must match state' });

export const productSchema = z.object({
  name: text(300).min(1),
  description: text(1000).default(''),
  hsn_sac: z.string().trim().regex(/^(\d{4,8})?$/, 'HSN/SAC must be 4-8 digits').default(''),
  unit: text(20).min(1).default('PCS'),
  default_rate_paise: z.number().int().min(0).max(1_000_000_000_00),
  gst_rate_bp: z.number().int().min(0).max(10_000),
  is_active: z.boolean().default(true),
});

const itemSchema = z.object({
  product_id: z.number().int().positive().nullish(),
  description: text(1000).min(1),
  hsn_sac: z.string().trim().regex(/^(\d{4,8})?$/, 'HSN/SAC must be 4-8 digits'),
  unit: text(20).min(1),
  qty: z.number().positive().max(1_000_000),
  rate_paise: z.number().int().min(0).max(1_000_000_000_00),
  gst_rate_bp: z.number().int().min(0).max(10_000),
});

export const documentSchema = z.object({
  doc_type: z.enum(['QUOTATION', 'TAX_INVOICE']),
  doc_number: docNumber.optional(),
  client_id: z.number().int().positive(),
  issue_date: date,
  due_date: date.nullish(),
  place_of_supply_state_code: stateCode.optional(),
  notes: text(2000).optional(),
  terms: text(3000).optional(),
  items: z.array(itemSchema).min(1).max(200),
});

export const convertSchema = z.object({ issue_date: date, due_date: date.nullish(), doc_number: docNumber.optional() });
export const statusSchema = z.object({ status: z.enum(['OPEN', 'ACCEPTED', 'REJECTED', 'ISSUED', 'PAID', 'CANCELLED']) });

export const listQuerySchema = z.object({
  type: z.enum(['QUOTATION', 'TAX_INVOICE']).optional(),
  status: z.enum(['OPEN', 'ACCEPTED', 'REJECTED', 'CONVERTED', 'ISSUED', 'PAID', 'CANCELLED']).optional(),
  q: z.string().max(100).optional(),
  from: date.optional(),
  to: date.optional(),
  client_id: z.coerce.number().int().positive().optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(200).default(25),
});
