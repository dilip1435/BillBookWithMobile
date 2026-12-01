export interface User {
  id: number;
  username: string;
  mustChangePassword: boolean;
}

export interface Company {
  business_name: string;
  address: string;
  state_code: string;
  gstin: string;
  pan: string;
  mobile: string;
  email: string;
  bank_account_name: string;
  bank_name: string;
  bank_account_no: string;
  bank_ifsc: string;
  default_terms: string;
  signature_file: string | null;
}

export interface Client {
  id: number;
  name: string;
  billing_address: string;
  shipping_same_as_billing: number;
  shipping_address: string;
  gstin: string;
  pan: string;
  mobile: string;
  state_code: string;
  is_active: number;
}

export interface Product {
  id: number;
  name: string;
  description: string;
  hsn_sac: string;
  unit: string;
  default_rate_paise: number;
  gst_rate_bp: number;
  is_active: number;
}

export interface Meta {
  states: { code: string; name: string }[];
  gst_rates_bp: number[];
  units: string[];
}

export type DocType = 'QUOTATION' | 'TAX_INVOICE';
export type DocStatus = 'OPEN' | 'ACCEPTED' | 'REJECTED' | 'CONVERTED' | 'ISSUED' | 'PAID' | 'CANCELLED';

export interface DocRow {
  id: number;
  doc_type: DocType;
  doc_number: string;
  status: DocStatus;
  issue_date: string;
  due_date: string | null;
  grand_total_paise: number;
  client_id: number;
  client_name: string;
}

export interface DocItem {
  id: number;
  line_no: number;
  product_id: number | null;
  description: string;
  hsn_sac: string;
  unit: string;
  qty_milli: number;
  rate_paise: number;
  amount_paise: number;
  gst_rate_bp: number;
}

export interface Party {
  name: string;
  address: string;
  gstin: string;
  pan: string;
  mobile: string;
  state_code: string;
}

export interface TaxSummary {
  hsn_sac: string;
  gst_rate_bp: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  total_tax_paise: number;
}

export interface Doc extends DocRow {
  place_of_supply_state_code: string;
  is_inter_state: number;
  seller: Company;
  bill_to: Party;
  ship_to: Party;
  subtotal_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  total_tax_paise: number;
  round_off_paise: number;
  amount_in_words: string;
  notes: string;
  terms: string;
  source_quotation_id: number | null;
  source_quotation_number: string | null;
  converted_invoice_id: number | null;
  items: DocItem[];
  tax_summary: TaxSummary[];
}

export interface BackupInfo {
  file: string;
  size_bytes: number;
  created_at: string;
}

export interface MonthRow {
  month: string;
  invoices: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  tax_paise: number;
  total_paise: number;
  paid_paise: number;
  outstanding_paise: number;
  cancelled: number;
}

export interface DriveStatus {
  configured: boolean;
  client_id: string;
  has_secret: boolean;
  connected: boolean;
  account: string | null;
  auto_sync: boolean;
  keep_remote: number;
  last_sync_at: string | null;
  last_sync_file: string | null;
  last_error: string | null;
  syncing: boolean;
  folder_name: string;
  live_sync: boolean;
  last_cycle_at: string | null;
  last_cycle_result: string | null;
  conflict: { remote_device?: string; remote_at?: string } | null;
  remote_device: string | null;
  remote_at: string | null;
  this_device: string;
  platform?: 'android'; // set by the phone engine only
  redirect_uri?: string;
}

export interface CycleResult {
  action: 'disabled' | 'none' | 'pulled' | 'pushed' | 'conflict' | 'remote_newer' | 'busy' | 'error';
  message?: string;
  remote?: { device?: string; at?: string };
}

export interface DriveFile {
  id: string;
  name: string;
  size_bytes: number;
  created_at: string;
}

export interface Overview {
  fy: string;
  from: string;
  to: string;
  current_fy: string;
  fys: string[];
  totals: Omit<MonthRow, 'month'>;
  months: MonthRow[];
  top_clients: { client_id: number; name: string; invoices: number; total_paise: number }[];
  quotations: Record<'OPEN' | 'ACCEPTED' | 'REJECTED' | 'CONVERTED', { count: number; total_paise: number }>;
  fy_summary: { fy: string; invoices: number; taxable_paise: number; tax_paise: number; total_paise: number; outstanding_paise: number }[];
}

export interface SmtpInfo { configured: boolean; host: string; port: number; secure: boolean; user: string; has_password: boolean; from_email: string; from_name: string }
export interface AccountInfo { username: string; email: string | null; mobile: string | null; smtp: SmtpInfo }
