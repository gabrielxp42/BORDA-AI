export type GatewayProvider = 'sicredi_pix' | 'mercadopago';
export type GatewayEnvironment = 'production' | 'sandbox';

export interface SicrediSecrets {
  clientId?: string;
  clientSecret?: string;
  certPem?: string;
  keyPem?: string;
  caPem?: string;
}

export interface PaymentGatewayRow {
  id: string;
  user_id: string;
  provider: GatewayProvider;
  environment: GatewayEnvironment;
  display_name: string | null;
  pix_key: string | null;
  cooperativa: string | null;
  conta: string | null;
  webhook_url: string | null;
  webhook_registered_at: string | null;
  is_active: boolean;
  secrets_encrypted: string | null;
  last_tested_at: string | null;
  last_test_status: string | null;
  last_test_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateChargeInput {
  txid: string;
  pixKey: string;
  amount: number;
  description: string;
  expirationSeconds?: number;
  infoAdicionais?: Array<{ nome: string; valor: string }>;
}

export interface CreateChargeResult {
  txid: string;
  status: string;
  pixCopiaECola: string;
  location: string | null;
  expiresAt: string;
  raw: Record<string, unknown>;
}

export interface ConsultChargeResult {
  txid: string;
  status: string;
  pixCopiaECola: string | null;
  location: string | null;
  paid: boolean;
  e2eid: string | null;
  paidAt: string | null;
  paidAmount: number | null;
  payerName: string | null;
  payerDocument: string | null;
  raw: Record<string, unknown>;
}

export interface ReceivedPixItem {
  endToEndId: string;
  txid?: string;
  valor: string;
  horario: string;
  infoPagador?: string;
  pagador?: {
    nome?: string;
    cpf?: string;
    cnpj?: string;
  };
}
