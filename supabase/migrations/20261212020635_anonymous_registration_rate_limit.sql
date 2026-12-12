-- Rate-limit public artist registration without storing raw IP addresses.
-- Only the Edge Function's service role can invoke this limiter.
CREATE TABLE IF NOT EXISTS public.rqms_registration_limits (
  ip_hash text PRIMARY KEY CHECK (length(ip_hash) = 64),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS rqms_registration_limits_window_idx
  ON public.rqms_registration_limits (window_started_at);

ALTER TABLE public.rqms_registration_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rqms_registration_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.rqms_registration_limits TO service_role;

CREATE OR REPLACE FUNCTION public.rqms_allow_registration(p_ip_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_attempts integer;
BEGIN
  IF p_ip_hash IS NULL OR length(p_ip_hash) <> 64 OR p_ip_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN false;
  END IF;

  DELETE FROM public.rqms_registration_limits
  WHERE window_started_at < pg_catalog.now() - interval '30 days';

  INSERT INTO public.rqms_registration_limits (ip_hash, window_started_at, attempts)
  VALUES (p_ip_hash, pg_catalog.now(), 1)
  ON CONFLICT (ip_hash) DO UPDATE
  SET window_started_at = CASE
        WHEN public.rqms_registration_limits.window_started_at < pg_catalog.now() - interval '1 hour'
          THEN pg_catalog.now()
        ELSE public.rqms_registration_limits.window_started_at
      END,
      attempts = CASE
        WHEN public.rqms_registration_limits.window_started_at < pg_catalog.now() - interval '1 hour'
          THEN 1
        ELSE public.rqms_registration_limits.attempts + 1
      END
  RETURNING attempts INTO v_attempts;

  RETURN v_attempts <= 10;
END;
$$;

REVOKE ALL ON FUNCTION public.rqms_allow_registration(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rqms_allow_registration(text) TO service_role;
