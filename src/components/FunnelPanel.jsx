'use client';
import { useState, useEffect } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { useTheme } from '@/lib/ThemeContext';

// Admin: per ad source, how many landing visits turned into accounts, confirmed
// emails, a first recorded session and a paid plan. Counts only; the database
// function (signup_funnel, migration 029) checks for an admin itself.
//
// Tag ad links like  https://www.kevi.online/welcome?utm_source=reddit&utm_campaign=adhd1

const RANGES = [['7 days', 7], ['30 days', 30], ['90 days', 90]];

function since(days, now = new Date()) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return d.toISOString().slice(0, 10);
}

const pct = (n, of) => (of > 0 ? `${Math.round((100 * n) / of)}%` : '—');

export default function FunnelPanel() {
  const { supabase } = useAuth();
  const { SURFACE, BORDER, MUTED, H1: TEXT, CORAL: A, ERR } = useTheme();
  const [days, setDays]   = useState(30);
  const [rows, setRows]   = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supabase) return;
    let alive = true;
    setRows(null); setError('');
    supabase.rpc('signup_funnel', { p_since: since(days) }).then(({ data, error: err }) => {
      if (!alive) return;
      if (err) { setError(err.message); setRows([]); return; }
      setRows(data || []);
    });
    return () => { alive = false; };
  }, [supabase, days]);

  const total = (rows || []).reduce((t, r) => ({
    visits: t.visits + Number(r.visits), signups: t.signups + Number(r.signups),
    confirmed: t.confirmed + Number(r.confirmed), recorded: t.recorded + Number(r.recorded),
    paying: t.paying + Number(r.paying),
  }), { visits: 0, signups: 0, confirmed: 0, recorded: 0, paying: 0 });

  const cell = { padding: '8px 12px', fontSize: 13, color: TEXT, textAlign: 'right', whiteSpace: 'nowrap' };
  const head = { ...cell, fontSize: 10.5, fontWeight: 600, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.07em' };
  const left = { textAlign: 'left' };

  const line = (r, key, bold) => (
    <tr key={key} style={{ borderTop: `1px solid ${BORDER}`, fontWeight: bold ? 600 : 400 }}>
      <td style={{ ...cell, ...left }}>{r.source}{r.campaign ? <span style={{ color: MUTED }}> · {r.campaign}</span> : null}</td>
      <td style={cell}>{r.visits}</td>
      <td style={cell}>{r.signups} <span style={{ color: MUTED, fontSize: 11 }}>{pct(r.signups, r.visits)}</span></td>
      <td style={cell}>{r.confirmed}</td>
      <td style={cell}>{r.recorded} <span style={{ color: MUTED, fontSize: 11 }}>{pct(r.recorded, r.signups)}</span></td>
      <td style={cell}>{r.paying}</td>
    </tr>
  );

  return (
    <section style={{ marginTop: 28 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 6 }}>
        <h2 style={{ fontFamily: 'var(--font-serif)', fontSize: 21, fontWeight: 400, margin: 0 }}>Where people come from</h2>
        <span style={{ display: 'inline-flex', gap: 4 }}>
          {RANGES.map(([label, d]) => (
            <button key={d} type="button" onClick={() => setDays(d)}
              style={{
                fontSize: 11.5, padding: '3px 9px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit',
                border: `1px solid ${d === days ? A : BORDER}`, background: 'transparent', color: d === days ? A : MUTED,
              }}>{label}</button>
          ))}
        </span>
      </div>
      <p style={{ fontSize: 12.5, color: MUTED, margin: '0 0 12px', lineHeight: 1.5 }}>
        Landing visits by the ad link’s <code>utm_source</code> / <code>utm_campaign</code>, and what those
        visitors did next. Sign-ups are counted from accounts created in the period.
      </p>
      {error && <p style={{ fontSize: 12.5, color: ERR, margin: '0 0 10px' }}>⚠ {error}</p>}
      {rows === null ? <p style={{ fontSize: 13, color: MUTED }}>Loading…</p> : (
        <div style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 12, overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 600 }}>
            <thead>
              <tr>
                <th style={{ ...head, ...left }}>Source</th>
                <th style={head}>Visits</th>
                <th style={head}>Sign-ups</th>
                <th style={head}>Confirmed</th>
                <th style={head}>Recorded</th>
                <th style={head}>Paying</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => line(r, i))}
              {rows.length > 1 && line({ source: 'Total', campaign: '', ...total }, 'total', true)}
              {rows.length === 0 && !error && (
                <tr><td colSpan={6} style={{ ...cell, ...left, color: MUTED }}>Nothing yet in this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
