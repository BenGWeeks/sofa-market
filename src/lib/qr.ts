/** A QR code's dark squares. A lower-case link is stored byte by byte; capitals and digits (an invoice) take much less room. */
import qrcode from 'qrcode-generator';

const SHORT = /^[0-9A-Z $%*+\-./:]+$/;

/** null: too long for any QR code. */
export function qrOf(text: string): { n: number; d: string } | null {
  const q = qrcode(0, 'M');
  q.addData(text, SHORT.test(text) ? 'Alphanumeric' : 'Byte');
  try { q.make(); } catch { return null; }
  const n = q.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  return { n, d };
}
/** An invoice as a wallet's camera reads it. */
export const invoiceCode = (invoice: string): string => `lightning:${invoice}`.toUpperCase();
