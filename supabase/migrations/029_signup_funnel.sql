-- Migration 029: where visitors come from, and how far they get.
--
-- Our own counter instead of an analytics vendor: no new processor for the
-- DPIA, no cookies, no banner. The landing page adds one to a per-day, per-
-- source tally (utm_source / utm_campaign of the ad link); nothing about the
-- visitor is stored. The source then travels in the "Start free" link into the
-- new account's user metadata (signup_source / signup_campaign), which is how
-- signup_funnel below can follow it to sign-ups, confirmed emails, a first
-- session and a paid plan. See src/lib/attribution.js.
--
-- Additive: until this runs, counting fails quietly and the admin funnel shows
-- an error; nothing else changes. Run in the Supabase SQL editor.

CREATE TABLE IF NOT EXISTS public.landing_visits (
  day      date    NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  source   text    NOT NULL,
  campaign text    NOT NULL DEFAULT '',
  visits   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, source, campaign)
);

ALTER TABLE public.landing_visits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_reads_landing_visits" ON public.landing_visits;
CREATE POLICY "admin_reads_landing_visits" ON public.landing_visits
  FOR SELECT USING (public.is_admin());

-- Anyone may call this — the landing page is public. It only ever adds one, the
-- tags must already be tidy (same rule as cleanTag in attribution.js), and a
-- day holds at most 300 sources, so a script can inflate a count but cannot
-- fill the table.
CREATE OR REPLACE FUNCTION public.count_landing_visit(p_source text, p_campaign text DEFAULT NULL)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public
AS $$
DECLARE
  v_day      date := (now() AT TIME ZONE 'utc')::date;
  v_campaign text := coalesce(p_campaign, '');
BEGIN
  IF p_source IS NULL OR p_source !~ '^[a-z0-9._-]{1,40}$' THEN RETURN; END IF;
  IF v_campaign <> '' AND v_campaign !~ '^[a-z0-9._-]{1,40}$' THEN RETURN; END IF;

  UPDATE public.landing_visits SET visits = visits + 1
   WHERE day = v_day AND source = p_source AND campaign = v_campaign;
  IF FOUND THEN RETURN; END IF;

  IF (SELECT count(*) FROM public.landing_visits WHERE day = v_day) >= 300 THEN RETURN; END IF;

  INSERT INTO public.landing_visits (day, source, campaign, visits)
  VALUES (v_day, p_source, v_campaign, 1)
  ON CONFLICT (day, source, campaign) DO UPDATE SET visits = public.landing_visits.visits + 1;
END;
$$;

REVOKE ALL ON FUNCTION public.count_landing_visit(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.count_landing_visit(text, text) TO anon, authenticated;

-- The funnel since a day, per source and campaign. Admins only: it reads
-- auth.users, so it checks is_admin() itself and returns nothing otherwise.
-- Counts only — no emails, no ids leave the database.
CREATE OR REPLACE FUNCTION public.signup_funnel(p_since date)
  RETURNS TABLE (source text, campaign text, visits bigint, signups bigint,
                 confirmed bigint, recorded bigint, paying bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN RETURN; END IF;

  RETURN QUERY
  WITH v AS (
    SELECT lv.source, lv.campaign, sum(lv.visits)::bigint AS visits
      FROM public.landing_visits lv
     WHERE lv.day >= p_since
     GROUP BY 1, 2
  ), u AS (
    SELECT coalesce(nullif(au.raw_user_meta_data->>'signup_source', ''), 'direct')  AS source,
           coalesce(au.raw_user_meta_data->>'signup_campaign', '')                AS campaign,
           count(*)::bigint                                                        AS signups,
           count(au.email_confirmed_at)::bigint                                    AS confirmed,
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM public.sessions s WHERE s.user_id::text = au.id::text))::bigint AS recorded,
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM public.subscriptions sub
              WHERE sub.user_id = au.id::text AND sub.status IN ('active', 'trialing', 'past_due')))::bigint AS paying
      FROM auth.users au
     WHERE au.created_at >= p_since
     GROUP BY 1, 2
  )
  SELECT coalesce(v.source, u.source), coalesce(v.campaign, u.campaign),
         coalesce(v.visits, 0), coalesce(u.signups, 0), coalesce(u.confirmed, 0),
         coalesce(u.recorded, 0), coalesce(u.paying, 0)
    FROM v FULL OUTER JOIN u ON v.source = u.source AND v.campaign = u.campaign
   ORDER BY 4 DESC, 3 DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.signup_funnel(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signup_funnel(date) TO authenticated;
