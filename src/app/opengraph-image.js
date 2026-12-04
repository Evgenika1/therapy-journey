import { ImageResponse } from 'next/og';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// The picture shown when a kevi.online link is shared (messengers, social
// posts, ads): the promise on the left, the real app's summary of a real
// session (public/landing/summary.png, translated, names changed) on the right.
export const alt = 'Kevi — remember every therapy session';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function OpengraphImage() {
  const shot = await readFile(join(process.cwd(), 'public/landing/summary.png'));
  const src = `data:image/png;base64,${shot.toString('base64')}`;
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', position: 'relative', color: '#FFFFFF', fontFamily: 'Georgia, serif',
        background: 'linear-gradient(135deg, #161A2E 0%, #23284A 60%, #4A3A4E 100%)' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} width={560} height={542} alt=""
          style={{ position: 'absolute', right: -30, top: 70, width: 560, height: 542, borderRadius: 18, border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 30px 80px rgba(0,0,0,0.45)' }} />
        <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '64px 72px', width: 680 }}>
          <div style={{ fontSize: 44, fontFamily: 'sans-serif', fontWeight: 600, letterSpacing: '-0.02em' }}>kevi</div>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: 64, lineHeight: 1.08 }}>Remember every session.</div>
            <div style={{ fontSize: 64, lineHeight: 1.08, fontStyle: 'italic', color: '#F4C9A0' }}>Grow between them.</div>
          </div>
          <div style={{ fontSize: 26, fontFamily: 'sans-serif', opacity: 0.9 }}>Transcripts and gentle summaries of online therapy · 30 free minutes</div>
        </div>
      </div>
    ),
    size,
  );
}
