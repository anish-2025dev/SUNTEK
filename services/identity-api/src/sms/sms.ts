/** Outbound SMS port (cloud/provider portable). Implementations never log the message text. */
export interface ISmsSender {
  /** Sends a one-time code. Must enforce its own timeout; throws on failure. */
  sendOtp(e164Phone: string, code: string, signal?: AbortSignal): Promise<void>;
}

/** Development/test sender: keeps the last code per phone in memory, logs nothing. */
export class FakeSmsSender implements ISmsSender {
  readonly sent: { phone: string; code: string; at: number }[] = [];
  failNext = false;

  sendOtp(phone: string, code: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('fake provider failure'));
    }
    this.sent.push({ phone, code, at: Date.now() });
    if (this.sent.length > 1000) this.sent.shift();
    return Promise.resolve();
  }

  lastCodeFor(phone: string): string | undefined {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      const s = this.sent[i];
      if (s?.phone === phone) return s.code;
    }
    return undefined;
  }
}

export interface Msg91Options {
  authKey: string;
  templateId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * MSG91 OTP flow API (India DLT-registered template). Bounded by a timeout; the caller has already
 * committed the challenge and never holds a DB transaction during this call.
 */
export class Msg91SmsSender implements ISmsSender {
  constructor(private readonly options: Msg91Options) {}

  async sendOtp(e164Phone: string, code: string, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 5_000);
    const res = await (this.options.fetchImpl ?? fetch)('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: { authkey: this.options.authKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        template_id: this.options.templateId,
        short_url: '0',
        recipients: [{ mobiles: e164Phone.replace(/^\+/, ''), otp: code }],
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`msg91 responded ${String(res.status)}`);
  }
}

/** Hosts a test sink may live on: the codes it receives must never leave the machine. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Development/test sender that POSTs `{ phone, code }` to a loopback sink (an end-to-end test
 * harness standing in for the SMS provider). Refused by config outside development/test.
 */
export class HttpSinkSmsSender implements ISmsSender {
  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!isLoopbackUrl(url)) throw new Error('SMS sink must be a loopback http URL');
  }

  async sendOtp(phone: string, code: string, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(2_000);
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, code }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`sms sink responded ${String(res.status)}`);
  }
}
