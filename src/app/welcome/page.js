import Link from 'next/link';
import Image from 'next/image';
import { after } from 'next/server';
import { headers } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import { sourceFromParams, withSource, isBot } from '@/lib/attribution';
import { PLANS, PLAN_ORDER, FREE_TRIAL_MINUTES } from '@/lib/plans';
import { landingStructuredData, jsonLdString } from '@/lib/seo';

// The page a visitor without an account sees at kevi.online (AuthProvider
// sends a signed-out "/" here). Public and server-rendered: it is what an ad
// lands on, often on a phone, so it is readable there too (globals.css,
// .landing-shell). The product pictures are drawn in HTML with made-up data,
// not screenshots of anyone's sessions. The screenshots in public/landing are
// the real app with a real session of the owner's, translated into English
// with the names changed ("When he was late again"), shown with her consent.

const DESCRIPTION = `Record your online therapy sessions, get a transcript and a gentle summary of what came up, and bring it into the next one. ${FREE_TRIAL_MINUTES} free minutes, no card needed.`;

export const metadata = {
  title: 'Kevi — remember every therapy session',
  description: DESCRIPTION,
  alternates: { canonical: '/welcome' },
};

const START = '/auth?mode=signup';

// "How it works": small pieces of the app built in HTML, in its night theme,
// with made-up text: no real session is shown (2026-12-14).
const TRANSCRIPT = [
  ['A', 'Therapist', '12:04', 'How did the week go after we talked about saying no?'],
  ['B', 'You', '12:15', 'Better than I expected. I turned down one extra project, and nothing bad happened.'],
  ['A', 'Therapist', '12:41', 'What did you notice in your body when you said it?'],
  ['B', 'You', '12:50', 'My chest was tight for a minute. Then it eased.'],
];
const TOPICS = [
  'Saying no to extra work',
  'Guilt after setting a limit',
  'Sleep in the busy weeks',
  'What “enough” looks like at work',
];
const PATTERNS = [
  'Saying yes before checking the calendar, then rushing to catch up',
  'Replaying a small mistake late at night',
  'Starting three things at once when a deadline gets close',
  'Feeling calmer on days you wrote things down',
];
const NEXT = [
  'Try one more “no” this week and notice how it feels',
  'Why guilt shows up even when the limit was fair',
  'A wind-down routine for weeknights',
];

function TranscriptFragment() {
  return (
    <div className="lp-frag" aria-label="Example transcript">
      {TRANSCRIPT.map(([who, name, time, line]) => (
        <div key={time} className="lp-frag-turn">
          <span className="lp-frag-avatar" aria-hidden="true">{who}</span>
          <div>
            <div className="lp-frag-meta"><strong>{name}</strong> <span>{time}</span></div>
            <p>{line}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

function ListFragment({ label, items, tone }) {
  return (
    <div className="lp-frag">
      <div className={`lp-frag-block lp-frag-${tone}`}>
        <div className="lp-frag-label">{label}</div>
        <ul>{items.map(t => <li key={t}>{t}</li>)}</ul>
      </div>
    </div>
  );
}

const STEPS = [
  [<TranscriptFragment key="t" />, 'Record the call.',
   'Press Record in Kevi when your Zoom or Meet session starts. Both voices are captured and written down.'],
  [<ListFragment key="s" label="Topics covered" items={TOPICS} tone="topics" />, 'Read what came up.',
   'A transcript and a calm summary: topics, key theme, emotions, breakthroughs.'],
  [<ListFragment key="n" label="For next session" items={NEXT} tone="next" />, 'Carry it forward.',
   'Small practices for the week, and notes to bring to your next session.'],
];

const FAQ = [
  ['Is Kevi a replacement for therapy?',
   'No. Kevi is a journal for the therapy you already have. It helps you remember and reflect between sessions; it does not diagnose, treat or give medical advice. If you are in crisis, contact a local crisis line or emergency services.'],
  ['Do I need my therapist’s permission to record?',
   'Please ask first. Most therapists are glad you want to remember the session, and asking keeps the trust between you. In some places their consent is also required by law, and it is your responsibility to have it.'],
  ['Which sessions can Kevi record?',
   'Online sessions on Zoom, Google Meet, Teams and others. Kevi records through your microphone: use your speakers and both voices are there, whichever app the call is in. With headphones, open the call in your browser and Kevi records its tab together with your microphone.'],
  ['Which languages does it understand?',
   'Kevi detects the language of the session by itself. English, Russian, Dutch, German, Spanish, French and many more work.'],
  ['Who can see my sessions?',
   'Only you. Your data is stored in the EU, encrypted, never sold and never used for advertising. You can download everything or delete your account at any time.'],
  ['What happens after the free minutes?',
   `You get ${FREE_TRIAL_MINUTES} free minutes once, no card needed. After that you choose a plan, or simply stop — nothing is charged unless you subscribe. Plans can be cancelled at any time.`],
];

function PatternsCard() {
  return (
    <div className="lp-card lp-mock" aria-hidden="true">
      <div className="lp-mock-label">Patterns · last 6 sessions</div>
      {[['Replaying criticism', 5], ['Need to be perfect at work', 4], ['Guilt after saying no', 3]].map(([t, n]) => (
        <div key={t} className="lp-bar-row">
          <span>{t}</span>
          <span className="lp-bar"><span style={{ width: `${(n / 6) * 100}%` }} /></span>
          <span className="lp-bar-n">{n}/6</span>
        </div>
      ))}
      <p className="lp-mock-p lp-mock-muted">Trigger seen most often: feedback given in front of others.</p>
    </div>
  );
}

function HomeworkCard() {
  return (
    <div className="lp-card lp-mock" aria-hidden="true">
      <div className="lp-mock-label">Between sessions</div>
      <div className="lp-check"><span className="lp-box lp-box-on">✓</span>When criticism sticks, write down one thing that went well that day.</div>
      <div className="lp-check"><span className="lp-box" />After visiting Mum, notice whether one comment colours the whole visit.</div>
      <div className="lp-mock-h">For your next session</div>
      <p className="lp-mock-p">Why does praise feel harder to believe than criticism?</p>
    </div>
  );
}

// One visit for this source, after the page has gone out, so counting never
// slows the page or breaks it. Anonymous key, no cookies: the visitor is not
// identified, only the tally grows (migration 029). Robots (ad review, link
// previews) are skipped, so the funnel shows people, not crawlers.
function countVisit({ source, campaign }, userAgent) {
  if (isBot(userAgent)) return;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return;
  after(async () => {
    try {
      const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
      const { error } = await sb.rpc('count_landing_visit', { p_source: source, p_campaign: campaign });
      if (error) console.warn('[welcome] count visit:', error.message);
    } catch (e) {
      console.warn('[welcome] count visit:', e?.message);
    }
  });
}

export default async function WelcomePage({ searchParams }) {
  const src = sourceFromParams(await searchParams);
  countVisit(src, (await headers()).get('user-agent'));
  const start = withSource(START, src);
  const structured = landingStructuredData({
    plans: PLANS, planOrder: PLAN_ORDER, freeTrialMinutes: FREE_TRIAL_MINUTES, faq: FAQ, description: DESCRIPTION,
  });
  return (
    <div className="landing-shell">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdString(structured) }} />
      <header className="lp-header">
        <span className="lp-logo">kevi</span>
        <nav className="lp-header-nav">
          <a href="#pricing">Pricing</a>
          <Link href="/auth">Sign in</Link>
          <Link href={start} className="lp-btn lp-btn-small">Start free</Link>
        </nav>
      </header>

      <main className="landing">
        <section className="lp-hero">
          <div className="lp-hero-text">
          <h1>Remember every session.<br /><em>Grow between them.</em></h1>
          <p className="lp-lead">
            Kevi records your online therapy session, turns it into a transcript, and gives you a gentle
            summary of what came up — the themes, the breakthroughs, the patterns across weeks — so
            you walk into the next session knowing where you left off.
          </p>
          <div className="lp-cta-row">
            <Link href={start} className="lp-btn">Start free — {FREE_TRIAL_MINUTES} minutes, no card needed</Link>
          </div>
          <p className="lp-phone-note">Kevi runs on your computer for now — open kevi.online there to start.</p>
          </div>
        </section>

        <figure className="lp-shot lp-shot-wide">
          <Image src="/landing/app.png" alt="Kevi showing a session called When he was late again: the list of recent sessions on the left and the summary of topics covered on the right"
            width={1568} height={684} priority sizes="(max-width: 1100px) 100vw, 1040px" />
          <figcaption>The real app, with a real session — translated into English, names changed.</figcaption>
        </figure>

        <section className="lp-section" id="how-it-works">
          <h2>How it works</h2>
          <ol className="lp-steps">
            {STEPS.map(([fragment, title, text]) => (
              <li key={title}>
                {fragment}
                <strong>{title}</strong><span>{text}</span>
              </li>
            ))}
          </ol>
        </section>

        {/* Kevi's main audience. Worded from the situation, never as help with
            ADHD itself: Kevi is a journal, not a treatment (Terms, section 1). */}
        <section className="lp-section lp-privacy lp-adhd">
          <div className="lp-adhd-top">
          <div>
          <h2>Especially helpful if you have ADHD</h2>
          <p className="lp-adhd-lead">
            A good session can be gone by the evening — the insight, the thing you agreed to try, what you
            meant to say next time. Kevi holds on to it, so your head doesn’t have to.
          </p>
          </div>
          <ListFragment label="Patterns / Triggers" items={PATTERNS} tone="patterns" />
          </div>
          <ul>
            <li><strong>Nothing to keep in your head.</strong> The whole session is written down, ready when you need it.</li>
            <li><strong>One short list for the week.</strong> The practices you agreed on, in one place — not lost in a notebook.</li>
            <li><strong>Pick up where you left off.</strong> A note of what to bring up, waiting before your next call.</li>
            <li><strong>No extra effort.</strong> Press Record once; Kevi does the rest after the call.</li>
          </ul>
        </section>

        <section className="lp-section lp-features">
          <div className="lp-feature">
            <h3>See the patterns</h3>
            <p>One session is a moment. Six are a story. Kevi shows the themes and triggers that keep coming back.</p>
            <PatternsCard />
          </div>
          <div className="lp-feature">
            <h3>Between sessions</h3>
            <p>The work doesn’t stop when the call ends. Keep the practices you agreed on, and jot down what to raise next time.</p>
            <HomeworkCard />
          </div>
        </section>

        <section className="lp-section lp-privacy">
          <h2>Private by design</h2>
          <ul>
            <li>Stored in the EU and encrypted.</li>
            <li>Never sold, never used for advertising.</li>
            <li>Download all your data, or delete your account, in one click.</li>
            <li>Made to be used openly, with your therapist’s knowledge.</li>
          </ul>
        </section>

        <section className="lp-section" id="pricing">
          <h2>Pricing</h2>
          <p className="lp-muted">Start with {FREE_TRIAL_MINUTES} free minutes. Then pick a plan — cancel any time.</p>
          <div className="lp-plans">
            {PLAN_ORDER.map(id => {
              const p = PLANS[id];
              return (
                <div key={id} className="lp-card lp-plan">
                  <div className="lp-plan-name">{p.name}</div>
                  <div className="lp-plan-price">€{p.priceEur}<span>/month</span></div>
                  <div className="lp-plan-sessions">{p.sessions} sessions a month</div>
                </div>
              );
            })}
          </div>
          <p className="lp-muted lp-small">Prices include VAT where applicable. A session is about an hour, with its summary.</p>
        </section>

        <section className="lp-section">
          <h2>Questions</h2>
          <div className="lp-faq">
            {FAQ.map(([q, a]) => (
              <details key={q}>
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </section>

        <section className="lp-cta">
          <div className="lp-cta-text">
            <span className="lp-logo">kevi</span>
            <div>
              <h2>Start with your next session</h2>
              <p>{FREE_TRIAL_MINUTES} free minutes, no card needed</p>
              <p className="lp-phone-note">Open kevi.online on your computer to start.</p>
            </div>
          </div>
          <Link href={start} className="lp-btn">Try Kevi free</Link>
        </section>
      </main>

      <footer className="lp-footer">
        <div className="lp-footer-cols">
          <div className="lp-footer-brand">
            <span className="lp-logo">kevi</span>
            <p>A private journal for your therapy and coaching sessions. Your data stays in the EU.</p>
          </div>
          <nav aria-label="Explore">
            <h3>Explore</h3>
            <a href="#how-it-works">How it works</a>
            <a href="#pricing">Pricing</a>
          </nav>
          <nav aria-label="Legal">
            <h3>Legal</h3>
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/terms">Terms</Link>
          </nav>
          <div>
            <h3>Contact</h3>
            <a href="mailto:hi@kevi.online">hi@kevi.online</a>
          </div>
        </div>
        <div className="lp-footer-bottom">
          <span>© 2026 Kevi</span>
          <span className="lp-footer-note">Kevi is not a replacement for therapy or an emergency service.</span>
        </div>
      </footer>
    </div>
  );
}
