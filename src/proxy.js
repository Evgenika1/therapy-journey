import { NextResponse } from 'next/server';
import { hasAuthCookie } from '@/lib/seo';

// "/" is the dashboard. A visitor without an account used to get its empty
// shell first and was only then sent to /welcome by AuthProvider, in the
// browser. Search engines and link previews saw the shell ("Good afternoon,
// there", "Loading…") instead of what Kevi is. Now the server sends anyone
// without a session cookie straight to /welcome, keeping an ad's utm tags.
// A stale cookie still gets the old path: the dashboard, then AuthProvider.
export function proxy(request) {
  if (hasAuthCookie(request.cookies.getAll().map(c => c.name))) return NextResponse.next();
  const url = request.nextUrl.clone();
  url.pathname = '/welcome';
  return NextResponse.redirect(url, 307);
}

export const config = { matcher: '/' };
