'use client';
import { useState, useEffect } from 'react';
import AppLayout from '@/components/AppLayout';
import { useAuth } from '@/components/AuthProvider';
import { useTheme } from '@/lib/ThemeContext';
import { homework as hwApi, sessions as sessionsApi } from '@/lib/api';
import { kindOf, KIND_LABELS } from '@/lib/sessionKind';

// describeTask writes the reason and the provenance into one field, separated
// by a blank line. Splitting them back out keeps the badge out of the prose
// without needing a second column in the table.
function splitDescription(text) {
  if (typeof text !== 'string' || !text.trim()) return { reason: '', from: '' };
  const m = text.match(/^([\s\S]*?)\n\n(From .+)$/);
  if (m) return { reason: m[1].trim(), from: m[2].trim() };
  return /^From /.test(text.trim()) ? { reason: '', from: text.trim() } : { reason: text.trim(), from: '' };
}

export default function HomeworkPage() {
  const { supabase } = useAuth();
  const { BG, SURFACE, BORDER, MUTED, H1: TEXT, CORAL: A } = useTheme();
  const [items,   setItems]   = useState([]);
  const [title,   setTitle]   = useState('');
  const [desc,    setDesc]    = useState('');
  const [due,     setDue]     = useState('');
  const [saving,  setSaving]  = useState(false);
  const [loading, setLoading] = useState(true);
  // add()/toggle()/del() had no catch: a rejected save cleared the form (or
  // flipped the checkbox) as if it had worked.
  const [error,   setError]   = useState('');
  // Which kind each task's session was. Tasks carry only a session_id, so the
  // label is resolved against the session list; a failure just hides labels.
  const [kindBySession, setKindBySession] = useState({});

  useEffect(() => {
    if (!supabase) return;
    // A failed load used to fall through to "No tasks yet", which reads as if
    // the tasks were gone.
    hwApi.list(supabase)
      .then(d => { setItems(d); setLoading(false); })
      .catch(err => {
        console.error('[Homework] list:', err?.message);
        setError('Could not load your tasks. Check your connection and reload the page.');
        setLoading(false);
      });
    sessionsApi.list(supabase)
      .then(list => setKindBySession(Object.fromEntries(list.map(s => [s.id, kindOf(s)]))))
      .catch(e => console.error('[Homework] session kinds:', e?.message));
  }, [supabase]);

  const mixedKinds = new Set(Object.values(kindBySession)).size > 1;

  async function add() {
    if (!title.trim()) return;
    setSaving(true); setError('');
    try {
      const item = await hwApi.save(supabase, { title, description: desc, due_date: due || null });
      setItems(i => [item, ...i]);
      setTitle(''); setDesc(''); setDue('');
    } catch (err) {
      console.error('[Homework] save:', err?.message);
      setError('Could not add the assignment: ' + (err?.message || 'unknown error'));
    } finally { setSaving(false); }
  }

  async function toggle(id, completed) {
    setError('');
    // Write first, then update the list — an optimistic flip that the database
    // rejected used to leave the UI showing the wrong state until a reload.
    try {
      await hwApi.update(supabase, id, { completed: !completed });
      setItems(i => i.map(x => x.id === id ? { ...x, completed: !completed } : x));
    } catch (err) {
      console.error('[Homework] toggle:', err?.message);
      setError('Could not update the assignment: ' + (err?.message || 'unknown error'));
    }
  }

  async function del(id) {
    setError('');
    try {
      await hwApi.delete(supabase, id);
      setItems(i => i.filter(x => x.id !== id));
    } catch (err) {
      console.error('[Homework] delete:', err?.message);
      setError('Could not delete the assignment: ' + (err?.message || 'unknown error'));
    }
  }

  const pending = items.filter(i => !i.completed);
  const done    = items.filter(i => i.completed);

  return (
    <AppLayout>
      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0, background: BG, fontFamily: '"Plus Jakarta Sans", sans-serif', color: TEXT, paddingBottom: 60 }}>
        <div style={{ padding: 32, maxWidth: 740, margin: '0 auto' }}>
          <div style={{ marginBottom: 32 }}>
            <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 32, fontWeight: 300, color: TEXT, margin: '0 0 4px' }}>Homework</h1>
            <p style={{ fontSize: 15, color: MUTED, margin: 0 }}>Tasks and steps from your sessions</p>
          </div>

          {/* Add form */}
          <div style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 24, marginBottom: 28 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Task title…"
                style={{ padding: '11px 14px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 14, outline: 'none' }} />
              <input value={desc} onChange={e => setDesc(e.target.value)} placeholder="Description (optional)…"
                style={{ padding: '11px 14px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 14, outline: 'none' }} />
              <div style={{ display: 'flex', gap: 10 }}>
                <input type="date" value={due} onChange={e => setDue(e.target.value)}
                  style={{ flex: 1, padding: '11px 14px', borderRadius: 10, border: `1px solid ${BORDER}`, background: BG, color: TEXT, fontSize: 14, outline: 'none' }} />
                <button onClick={add} disabled={!title.trim() || saving}
                  style={{ padding: '11px 28px', borderRadius: 10, border: 'none', background: title.trim() ? A : BORDER, color: '#fff', fontSize: 14, fontWeight: 500, cursor: title.trim() ? 'pointer' : 'default', flexShrink: 0 }}>
                  {saving ? 'Adding…' : 'Add'}
                </button>
              </div>
            </div>
            {error && <p style={{ fontSize: 13, color: '#DC2626', margin: '12px 0 0', lineHeight: 1.5 }}>⚠ {error}</p>}
          </div>

          {loading && <p style={{ color: MUTED }}>Loading…</p>}

          {pending.length > 0 && (
            <div style={{ marginBottom: 28 }}>
              <p style={{ fontSize: 12, fontWeight: 600, color: MUTED, margin: '0 0 12px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>To Do ({pending.length})</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {pending.map(item => (
                  <div key={item.id} style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 14 }}>
                    <button onClick={() => toggle(item.id, item.completed)}
                      style={{ width: 22, height: 22, borderRadius: 6, border: `2px solid ${BORDER}`, background: 'transparent', cursor: 'pointer', flexShrink: 0 }}
                      onMouseEnter={e => e.currentTarget.style.borderColor = A}
                      onMouseLeave={e => e.currentTarget.style.borderColor = BORDER} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <p style={{ fontSize: 15, fontWeight: 500, color: TEXT, margin: '0 0 2px' }}>{item.title}</p>
                      {(() => { const d = splitDescription(item.description); return (<>
                        {d.reason && <p style={{ fontSize: 13, color: MUTED, margin: '0 0 4px', lineHeight: 1.5 }}>{d.reason}</p>}
                        {mixedKinds && item.session_id && kindBySession[item.session_id] && (
                          <span style={{ display: 'inline-block', fontSize: 10.5, fontWeight: 600, color: MUTED, border: `1px solid ${BORDER}`, borderRadius: 999, padding: '1px 8px', marginBottom: 4 }}>
                            {KIND_LABELS[kindBySession[item.session_id]]}
                          </span>
                        )}
                        {/* Where it came from, as a quiet mark rather than a
                            sentence — it is provenance, not content. */}
                        {(d.from || item.session_id) && (
                          <span style={{ display: 'inline-block', fontSize: 10.5, fontWeight: 600, color: A, background: A + '14', border: `1px solid ${A}33`, borderRadius: 6, padding: '2px 7px', margin: '0 0 4px', letterSpacing: '0.03em' }}>
                            ✦ {d.from || 'From a session'}
                          </span>
                        )}
                      </>); })()}
                      {item.due_date && <p style={{ fontSize: 12, color: MUTED, margin: 0 }}>Due: {new Date(item.due_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</p>}
                    </div>
                    <button onClick={() => del(item.id)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: MUTED, fontSize: 18, opacity: 0.5 }}>×</button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {done.length > 0 && (
            <div>
              {/* Completed tasks were MUTED at 0.55 opacity, which measured 1.82 / 2.06 /
                  2.61 against the 4.5:1 this size needs — effectively invisible on the
                  morning background. MUTED is tuned as 3:1 secondary text (see
                  timeTheme.js); dimming it further is never safe. Body colour at 0.75
                  reads as finished without being unreadable, and the tick keeps its
                  full accent. */}
              <p style={{ fontSize: 12, fontWeight: 600, color: MUTED, margin: '0 0 12px', textTransform: 'uppercase', letterSpacing: '0.07em' }}>Completed ({done.length})</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {done.map(item => (
                  <div key={item.id} style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 14 }}>
                    <button onClick={() => toggle(item.id, item.completed)}
                      style={{ width: 22, height: 22, borderRadius: 6, border: 'none', background: A, color: '#fff', cursor: 'pointer', fontSize: 11, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, flexShrink: 0 }}>✓</button>
                    <div style={{ flex: 1 }}>
                      <p style={{ fontSize: 15, color: TEXT, opacity: 0.75, margin: 0, textDecoration: 'line-through' }}>{item.title}</p>
                    </div>
                    <button onClick={() => del(item.id)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: MUTED, fontSize: 18, opacity: 0.5 }}>×</button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <div style={{ textAlign: 'center', padding: '60px 0' }}>
              <p style={{ fontFamily: 'var(--font-serif)', fontSize: 26, fontWeight: 300, color: TEXT, margin: '0 0 8px' }}>No tasks yet</p>
              <p style={{ fontSize: 15, color: MUTED }}>Add a task above.</p>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
