/**
 * The website a shared link opens, for anyone, from any device.
 *
 * Never `window.location.origin`: on a staging or Railway host that would hand
 * out a staging link. Same default as the server's `APP_URL`.
 */
export const PUBLIC_SITE_URL: string = (
  (import.meta.env.VITE_APP_URL as string | undefined)?.trim() || 'https://bombino.onshorelabs.co.in'
).replace(/\/+$/, '');

/** The public tracking page for an AWB. */
export function trackingShareUrl(awb: string): string {
  return `${PUBLIC_SITE_URL}/shipment/${encodeURIComponent(awb.trim())}`;
}
