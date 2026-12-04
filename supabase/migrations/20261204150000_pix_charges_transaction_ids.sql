ALTER TABLE public.pix_charges
  ADD COLUMN IF NOT EXISTS transaction_ids uuid[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_pix_charges_transaction_ids_gin
  ON public.pix_charges USING gin(transaction_ids);
