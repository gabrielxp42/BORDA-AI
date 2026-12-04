-- Migration: Sicredi Pix Automated Gateway & Charges for BORDA-AI
-- Secrets are encrypted at rest by /api/pix/* using AES-256-GCM (PIX_ENCRYPTION_KEY).
-- Client roles (anon/authenticated) cannot read payment_gateways directly; all access goes through /api/pix/config.

CREATE TABLE IF NOT EXISTS public.payment_gateways (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'sicredi_pix' CHECK (provider IN ('sicredi_pix', 'mercadopago')),
  environment text NOT NULL DEFAULT 'production' CHECK (environment IN ('production', 'sandbox')),
  display_name text,
  pix_key text,
  cooperativa text,
  conta text,
  webhook_url text,
  webhook_registered_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  secrets_encrypted text,
  last_tested_at timestamptz,
  last_test_status text,
  last_test_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, provider)
);

CREATE TABLE IF NOT EXISTS public.pix_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  gateway_id uuid REFERENCES public.payment_gateways(id) ON DELETE SET NULL,
  provider text NOT NULL DEFAULT 'sicredi_pix',
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  order_ids uuid[] NOT NULL DEFAULT '{}',
  client_id uuid,
  txid text NOT NULL UNIQUE,
  e2eid text,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'ATIVA',
  pix_copia_e_cola text,
  location text,
  expires_at timestamptz,
  paid_at timestamptz,
  payer_name text,
  payer_document text,
  raw_payload jsonb,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_gateways_user_provider ON public.payment_gateways(user_id, provider);
CREATE INDEX IF NOT EXISTS idx_pix_charges_user_status ON public.pix_charges(user_id, status);
CREATE INDEX IF NOT EXISTS idx_pix_charges_order_id ON public.pix_charges(order_id);
CREATE INDEX IF NOT EXISTS idx_pix_charges_order_ids_gin ON public.pix_charges USING gin(order_ids);
CREATE INDEX IF NOT EXISTS idx_pix_charges_txid ON public.pix_charges(txid);

ALTER TABLE public.payment_gateways ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pix_charges ENABLE ROW LEVEL SECURITY;

-- Strict protection: zero client SELECT/INSERT/UPDATE/DELETE policies on payment_gateways.
-- Only service_role (backend serverless functions) can access payment_gateways.
REVOKE ALL ON public.payment_gateways FROM anon, authenticated;

-- Authenticated owner can view their own charges (status polling / UI history).
DROP POLICY IF EXISTS "Users can view own pix charges" ON public.pix_charges;
CREATE POLICY "Users can view own pix charges"
  ON public.pix_charges
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.update_pix_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_gateways_updated_at ON public.payment_gateways;
CREATE TRIGGER trg_payment_gateways_updated_at
  BEFORE UPDATE ON public.payment_gateways
  FOR EACH ROW
  EXECUTE FUNCTION public.update_pix_updated_at();

DROP TRIGGER IF EXISTS trg_pix_charges_updated_at ON public.pix_charges;
CREATE TRIGGER trg_pix_charges_updated_at
  BEFORE UPDATE ON public.pix_charges
  FOR EACH ROW
  EXECUTE FUNCTION public.update_pix_updated_at();
