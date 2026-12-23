-- Migration 030: what happens between "Start free" and an account.
--
-- 029 counts landing visits and, through user metadata, sign-ups onwards. The
-- gap in between was blind: 370 ad visits and no sign-up (Dec 2026) could mean
-- nobody pressed "Start free", or the form scared them off, or it failed. The
-- sign-up form now adds one to a per-day, per-step, per-source tally. Same
-- privacy as 029: no cookies, nothing about the visitor, only the count.
--
-- Additive: until this runs, counting fails quietly. Run in the Supabase SQL editor.

CREATE TABLE IF NOT EXISTS public.funnel_steps (
  day      date    NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  step     text    NOT NULL,
  source   text    NOT NULL,
  campaign text    NOT NULL DEFAULT '',
  hits     integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, step, source, campaign)
);

ALTER TABLE public.funnel_steps ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_reads_funnel_steps" ON public.funnel_steps;
CREATE POLICY "admin_reads_funnel_steps" ON public.funnel_steps
  FOR SELECT USING (public.is_admin());

-- Only the steps in src/lib/funnelSteps.js; anything else is ignored, so a
-- script can inflate a count but cannot invent rows.
CREATE OR REPLACE FUNCTION public.count_funnel_step(p_step text, p_source text, p_campaign text DEFAULT NULL)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public
AS $$
DECLARE
  v_day      date := (now() AT TIME ZONE 'utc')::date;
  v_campaign text := coalesce(p_campaign, '');
BEGIN
  IF p_step IS NULL OR p_step NOT IN (
    'signup_view', 'signup_submit', 'bad_email', 'bad_password', 'password_mismatch',
    'no_consent', 'signup_error', 'email_send_error', 'confirm_sent', 'signed_in'
  ) THEN RETURN; END IF;
  IF p_source IS NULL OR p_source !~ '^[a-z0-9._-]{1,40}$' THEN RETURN; END IF;
  IF v_campaign <> '' AND v_campaign !~ '^[a-z0-9._-]{1,40}$' THEN RETURN; END IF;

  UPDATE public.funnel_steps SET hits = hits + 1
   WHERE day = v_day AND step = p_step AND source = p_source AND campaign = v_campaign;
  IF FOUND THEN RETURN; END IF;

  IF (SELECT count(*) FROM public.funnel_steps WHERE day = v_day) >= 1000 THEN RETURN; END IF;

  INSERT INTO public.funnel_steps (day, step, source, campaign, hits)
  VALUES (v_day, p_step, p_source, v_campaign, 1)
  ON CONFLICT (day, step, source, campaign) DO UPDATE SET hits = public.funnel_steps.hits + 1;
END;
$$;

REVOKE ALL ON FUNCTION public.count_funnel_step(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.count_funnel_step(text, text, text) TO anon, authenticated;
