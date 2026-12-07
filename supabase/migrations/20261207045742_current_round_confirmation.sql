ALTER TABLE public.musicians
  ADD COLUMN IF NOT EXISTS current_round_confirmed BOOLEAN NOT NULL DEFAULT FALSE;
