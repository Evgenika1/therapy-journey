import { ImageResponse } from 'next/og';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// The picture shown when a kevi.online link is shared (messengers, social
// posts, ads). The landing page's own photograph of a windowsill at sunrise,
// darkened on the left so the line stays readable at a thumbnail's size.
export const alt = 'Kevi — remember every therapy session';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function OpengraphImage() {
  const photo = await readFile(join(process.cwd(), 'public/landing/og.jpg'));
  const src = `data:image/jpeg;base64,${photo.toString('base64')}`;
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', position: 'relative', color: '#FFFFFF', fontFamily: 'Georgia, serif' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} width={1200} height={630} style={{ position: 'absolute', inset: 0, width: 1200, height: 630, objectFit: 'cover' }} alt="" />
        <div style={{ position: 'absolute', inset: 0, display: 'flex', background: 'linear-gradient(90deg, rgba(22,20,44,0.82) 0%, rgba(22,20,44,0.55) 48%, rgba(22,20,44,0.05) 100%)' }} />
        <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '64px 72px', width: '100%' }}>
          <div style={{ fontSize: 44, fontFamily: 'sans-serif', fontWeight: 600, letterSpacing: '-0.02em' }}>kevi</div>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: 72, lineHeight: 1.08 }}>Remember every session.</div>
            <div style={{ fontSize: 72, lineHeight: 1.08, fontStyle: 'italic', color: '#F4C9A0' }}>Grow between them.</div>
          </div>
          <div style={{ fontSize: 28, fontFamily: 'sans-serif', opacity: 0.9 }}>Transcripts and gentle summaries of online therapy · 30 free minutes</div>
        </div>
      </div>
    ),
    size,
  );
}
