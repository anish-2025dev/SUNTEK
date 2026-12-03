/** Agreement upload (plan §9): `.md` or `.pdf`, at most 640 KiB, base64 for the JSON body. */
export const MAX_AGREEMENT_BYTES = 640 * 1024;

export type AgreementFile =
  | { ok: true; contentType: 'text/markdown' | 'application/pdf'; bodyBase64: string; size: number }
  | { ok: false; error: string };

export function agreementContentType(name: string): 'text/markdown' | 'application/pdf' | null {
  const n = name.toLowerCase();
  if (n.endsWith('.md') || n.endsWith('.markdown')) return 'text/markdown';
  if (n.endsWith('.pdf')) return 'application/pdf';
  return null;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export async function readAgreementFile(file: File): Promise<AgreementFile> {
  const contentType = agreementContentType(file.name);
  if (!contentType) return { ok: false, error: 'Choose a .md or .pdf file.' };
  if (file.size === 0) return { ok: false, error: 'The file is empty.' };
  if (file.size > MAX_AGREEMENT_BYTES)
    return { ok: false, error: 'The file is larger than 640 KiB.' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (contentType === 'application/pdf' && !startsWith(bytes, '%PDF-')) {
    return { ok: false, error: 'The file is not a PDF.' };
  }
  return { ok: true, contentType, bodyBase64: toBase64(bytes), size: bytes.length };
}

function startsWith(bytes: Uint8Array, magic: string): boolean {
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
