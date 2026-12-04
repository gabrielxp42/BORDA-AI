ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS gabi_executive_config jsonb NOT NULL DEFAULT '{}'::jsonb;
