// "Email me the link" on the phone screen: a person on a phone gets the
// address to open on their computer. One email per ten minutes per account,
// so the button cannot be used to fill someone's inbox.
export const LAPTOP_LINK_GAP_SECONDS = 10 * 60;

// Seconds left before another link may be sent; 0 means now.
export function laptopLinkWait(lastSentIso, now = new Date()) {
  const last = Date.parse(lastSentIso ?? '');
  if (Number.isNaN(last)) return 0;
  const left = LAPTOP_LINK_GAP_SECONDS - Math.floor((now.getTime() - last) / 1000);
  return left > 0 ? left : 0;
}
