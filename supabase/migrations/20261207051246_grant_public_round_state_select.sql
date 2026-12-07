-- Public QR request pages need these two round-state fields to render availability.
-- Keep the grant column-scoped; other musician columns remain unchanged.
GRANT SELECT (current_round_confirmed, request_paused)
ON TABLE public.musicians
TO anon;
