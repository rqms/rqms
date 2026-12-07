ALTER TABLE public.musicians
  ADD COLUMN IF NOT EXISTS request_paused BOOLEAN NOT NULL DEFAULT FALSE;

DROP POLICY IF EXISTS "customers can request songs from active artists" ON public.requests;
DROP POLICY IF EXISTS "customers can request songs for registered artists" ON public.requests;

CREATE POLICY "customers can request songs for registered artists"
  ON public.requests
  FOR INSERT
  TO anon
  WITH CHECK (
    status = 'waiting'
    AND EXISTS (
      SELECT 1
      FROM public.musicians AS musician
      WHERE musician.id = requests.musician_id
    )
  );
