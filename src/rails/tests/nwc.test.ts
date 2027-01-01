import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import { bytesToHex } from 'nostr-tools/utils';
import { NwcClient, NwcError, RailsValidationError, parseNwcUri } from '../src/index.js';
import { FakePool } from './helpers/fake-pool.js';
import { fakeWebSocket } from './helpers/fake-websocket.js';

const INVOICE_1000_SATS = `lnbc10u1p${'q'.repeat(60)}`;
const INVOICE_ANY_AMOUNT = `lnbc1p${'q'.repeat(60)}`;

const walletPubkey = getPublicKey(generateSecretKey());
const clientHex = bytesToHex(generateSecretKey());

describe('parseNwcUri', () => {
  it('parses a valid connection string', () => {
    const relay = encodeURIComponent('wss://relay.example/v1');
    const connection = parseNwcUri(
      `nostr+walletconnect://${walletPubkey}?relay=${relay}&secret=${clientHex}&lud16=Tips@Pay.Example.com`,
    );
    expect(connection.walletPubkey).toBe(walletPubkey);
    expect(connection.relays).toEqual(['wss://relay.example/v1']);
    expect(connection.lud16).toBe('tips@pay.example.com');
    expect(bytesToHex(connection.secret)).toBe(clientHex);
    expect(connection.clientPubkey).toBe(getPublicKey(connection.secret));
    expect(JSON.stringify(connection)).not.toContain(clientHex);
  });

  it('accepts several unencoded relays', () => {
    const connection = parseNwcUri(
      `nostr+walletconnect://${walletPubkey}?relay=wss://a.example&relay=wss://b.example&secret=${clientHex}`,
    );
    expect(connection.relays).toEqual(['wss://a.example', 'wss://b.example']);
  });

  it.each([
    ['a wrong scheme', `https://${walletPubkey}?relay=wss://r.example&secret=${clientHex}`],
    ['a short wallet key', `nostr+walletconnect://abc123?relay=wss://r.example&secret=${clientHex}`],
    ['no relay', `nostr+walletconnect://${walletPubkey}?secret=${clientHex}`],
    ['a plaintext relay', `nostr+walletconnect://${walletPubkey}?relay=ws://r.example&secret=${clientHex}`],
    ['no secret', `nostr+walletconnect://${walletPubkey}?relay=wss://r.example`],
    ['a short secret', `nostr+walletconnect://${walletPubkey}?relay=wss://r.example&secret=abcd`],
    ['plain text', 'hello'],
  ])('rejects %s', (_label, uri) => {
    expect(() => parseNwcUri(uri)).toThrow(RailsValidationError);
  });

  it('never echoes the secret in error messages', () => {
    try {
      parseNwcUri(`nostr+walletconnect://nothex?relay=wss://r.example&secret=${clientHex}`);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(clientHex);
    }
  });
});

type WalletBehavior = {
  encryption: string | null;
  failPayments?: boolean;
  silent?: boolean;
  invoice?: unknown;
  preimage?: string;
};

function setup(behavior: WalletBehavior) {
  const fake = new FakePool();
  const walletSecret = generateSecretKey();
  const walletKey = getPublicKey(walletSecret);
  const handled: { scheme: string; method: string; params: Record<string, unknown>; tags: string[][] }[] = [];
  const warnings: string[] = [];

  fake.stored.push(
    finalizeEvent(
      {
        kind: 13194,
        content: 'get_balance make_invoice pay_invoice',
        tags: behavior.encryption ? [['encryption', behavior.encryption]] : [],
        created_at: 1_700_000_000,
      },
      walletSecret,
    ),
  );

  fake.onPublish = (event: Event) => {
    if (event.kind !== 23194 || behavior.silent) return;
    const scheme = event.tags.find((t) => t[0] === 'encryption')?.[1] ?? 'nip04';
    const key = nip44.v2.utils.getConversationKey(walletSecret, event.pubkey);
    const decrypt = (c: string) =>
      scheme === 'nip44_v2' ? nip44.v2.decrypt(c, key) : nip04.decrypt(walletSecret, event.pubkey, c);
    const encrypt = (p: string) =>
      scheme === 'nip44_v2' ? nip44.v2.encrypt(p, key) : nip04.encrypt(walletSecret, event.pubkey, p);
    const request = JSON.parse(decrypt(event.content)) as { method: string; params: Record<string, unknown> };
    handled.push({ scheme, ...request, tags: event.tags });

    let body: Record<string, unknown>;
    if (request.method === 'get_balance') {
      body = { result_type: 'get_balance', result: { balance: 21_000_500 } };
    } else if (request.method === 'make_invoice') {
      body = {
        result_type: 'make_invoice',
        result: { type: 'incoming', invoice: behavior.invoice ?? INVOICE_1000_SATS, payment_hash: 'ab'.repeat(32), amount: request.params.amount },
      };
    } else if (behavior.failPayments) {
      body = { result_type: 'pay_invoice', error: { code: 'INSUFFICIENT_BALANCE', message: 'not enough sats' } };
    } else {
      body = { result_type: 'pay_invoice', result: { preimage: behavior.preimage ?? 'cd'.repeat(32), fees_paid: 2_000 } };
    }
    fake.emit(
      finalizeEvent(
        {
          kind: 23195,
          content: encrypt(JSON.stringify(body)),
          tags: [
            ['p', event.pubkey],
            ['e', event.id],
          ],
          created_at: 1_700_000_001,
        },
        walletSecret,
      ),
    );
  };

  const client = new NwcClient(
    `nostr+walletconnect://${walletKey}?relay=wss://relay.example&secret=${bytesToHex(generateSecretKey())}`,
    { pool: fake, timeoutMs: 1_000, onWarning: (m) => warnings.push(m) },
  );
  return { fake, client, handled, warnings, walletKey };
}

describe('NwcClient against an in-memory wallet service', () => {
  it('negotiates NIP-44 and reads the balance', async () => {
    const { client, handled, warnings, walletKey, fake } = setup({ encryption: 'nip44_v2 nip04' });
    expect(await client.getBalance()).toEqual({ balanceMsats: 21_000_500, balanceSats: 21_000 });
    expect(handled[0]?.scheme).toBe('nip44_v2');
    expect(handled[0]?.tags).toEqual([
      ['p', walletKey],
      ['encryption', 'nip44_v2'],
    ]);
    expect(warnings).toEqual([]);
    expect(fake.subs.every((s) => s.closed)).toBe(true);
  });

  it('makes an invoice in millisats and returns it', async () => {
    const { client, handled } = setup({ encryption: 'nip44_v2' });
    const invoice = await client.makeInvoice({ amountSats: 1000, description: 'Tip for the reporter' });
    expect(handled[0]).toMatchObject({ method: 'make_invoice', params: { amount: 1_000_000, description: 'Tip for the reporter' } });
    expect(invoice).toMatchObject({ invoice: INVOICE_1000_SATS, amountSats: 1000, paymentHash: 'ab'.repeat(32) });
  });

  it.each([
    ['wrong amount', INVOICE_1000_SATS],
    ['missing amount', INVOICE_ANY_AMOUNT],
  ] as const)('rejects a make_invoice response with a %s', async (_, invoice) => {
    const { client } = setup({ encryption: 'nip44_v2', invoice });
    await expect(client.makeInvoice({ amountSats: 1 })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('rejects an array in place of a wallet invoice even when the amount matches', async () => {
    const { client } = setup({ encryption: 'nip44_v2', invoice: [INVOICE_1000_SATS] });
    await expect(client.makeInvoice({ amountSats: 1000 })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('refuses an explicit zero payment amount before asking the wallet to pay', async () => {
    const { client, fake } = setup({ encryption: 'nip44_v2' });
    await expect(client.payInvoice(`lnbc0n1p${'q'.repeat(60)}`)).rejects.toBeInstanceOf(RailsValidationError);
    expect(fake.published).toHaveLength(0);
  });

  it('never publishes a payment after the response subscription failed to start', async () => {
    const fake = new FakePool();
    fake.subscribeMany = () => { throw new Error('subscription failed'); };
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example&secret=${clientHex}`,
      { pool: fake, encryption: 'nip44_v2' },
    );
    vi.useFakeTimers();
    try {
      await expect(client.payInvoice(INVOICE_1000_SATS)).rejects.toThrow('subscription failed');
      await vi.runAllTimersAsync();
      expect(fake.published).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out without paying when an injected pool never signals readiness', async () => {
    const fake = new FakePool();
    const close = vi.fn();
    fake.subscribeMany = () => ({ close });
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example&secret=${clientHex}`,
      { pool: fake, encryption: 'nip44_v2', timeoutMs: 2000 },
    );
    vi.useFakeTimers();
    try {
      const result = client.payInvoice(INVOICE_1000_SATS).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await result).toMatchObject({ code: 'TIMEOUT' });
      expect(close).toHaveBeenCalledOnce();
      expect(fake.published).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never publishes a payment on a relay that connects after the request timed out', async () => {
    const sent: string[] = [];
    class SlowRelay extends fakeWebSocket({ 'relay.example': 'hang' }) {
      constructor(url: string) {
        super(url);
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 1700);
      }
      override send(data: string): void {
        sent.push(JSON.parse(data)[0]);
        super.send(data);
      }
    }
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example&secret=${clientHex}`,
      { webSocketImplementation: SlowRelay, encryption: 'nip44_v2', timeoutMs: 1550 },
    );
    vi.useFakeTimers();
    try {
      const result = client.payInvoice(INVOICE_1000_SATS).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1600);
      expect(await result).toMatchObject({ code: 'TIMEOUT' });
      await vi.advanceTimersByTimeAsync(200);
      expect(sent).toContain('REQ');
      expect(sent).not.toContain('EVENT');
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it('never publishes a payment if the only relay closes the response subscription', async () => {
    const sent: string[] = [];
    class ReadDisabled extends fakeWebSocket({ 'relay.example': 'accept' }) {
      override send(data: string): void {
        const [kind, id] = JSON.parse(data);
        sent.push(kind);
        if (kind === 'REQ') this.reply(['CLOSED', id, 'blocked: read disabled']);
        else super.send(data);
      }
    }
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example&secret=${clientHex}`,
      { webSocketImplementation: ReadDisabled, encryption: 'nip44_v2', timeoutMs: 500 },
    );
    try {
      await expect(client.payInvoice(INVOICE_1000_SATS)).rejects.toMatchObject({ code: 'PUBLISH_FAILED' });
      expect(sent).toContain('REQ');
      expect(sent).not.toContain('EVENT');
    } finally {
      client.close();
    }
  });

  it('does not reconnect a failed relay to send a payment after another relay became ready', async () => {
    const payments: string[] = [];
    let attempts = 0;
    class PartialFailure extends fakeWebSocket({ 'ready.example': 'accept', 'failed.example': 'hang' }) {
      constructor(url: string) {
        super(url);
        if (new URL(url).host !== 'failed.example') return;
        if (++attempts === 1) setTimeout(() => this.onerror?.({}), 1);
        else setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 250);
      }
      override send(data: string): void {
        if (JSON.parse(data)[0] === 'EVENT') payments.push(new URL(this.url).host);
        super.send(data);
      }
    }
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://ready.example&relay=wss://failed.example&secret=${clientHex}`,
      { webSocketImplementation: PartialFailure, encryption: 'nip44_v2', timeoutMs: 100 },
    );
    vi.useFakeTimers();
    try {
      const result = client.payInvoice(INVOICE_1000_SATS).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(120);
      expect(await result).toMatchObject({ code: 'TIMEOUT' });
      expect(payments).toEqual(['ready.example']);
      await vi.advanceTimersByTimeAsync(300);
      expect(payments).toEqual(['ready.example']);
      expect(attempts).toBe(1);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it('excludes a disconnected relay even when automatic reconnect keeps its subscription alive', async () => {
    const payments: string[] = [];
    let attempts = 0;
    class Reconnecting extends fakeWebSocket({ 'first.example': 'hang', 'second.example': 'hang' }) {
      constructor(url: string) {
        super(url);
        const first = new URL(url).host === 'first.example';
        const initial = first && ++attempts === 1;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
          if (initial) setTimeout(() => {
            this.readyState = 3;
            this.onclose?.({ code: 1006 });
          }, 10);
        }, !first ? 50 : initial ? 1 : 250);
      }
      override send(data: string): void {
        const [kind, arg] = JSON.parse(data);
        if (kind === 'EVENT') {
          payments.push(new URL(this.url).host);
          this.reply(['OK', arg.id, true, '']);
        } else super.send(data);
      }
    }
    const pool = new AbstractSimplePool({
      verifyEvent,
      websocketImplementation: Reconnecting as unknown as typeof WebSocket,
      enableReconnect: true,
      maxWaitForConnection: 500,
    });
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://first.example&relay=wss://second.example&secret=${clientHex}`,
      { pool, encryption: 'nip44_v2', timeoutMs: 100 },
    );
    vi.useFakeTimers();
    try {
      const result = client.payInvoice(INVOICE_1000_SATS).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(120);
      expect(await result).toMatchObject({ code: 'TIMEOUT' });
      expect(payments).toEqual(['second.example']);
      await vi.advanceTimersByTimeAsync(300);
      expect(payments).toEqual(['second.example']);
      expect(attempts).toBe(1);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it('reports a failed connection status lookup instead of publishing', async () => {
    const { fake, client } = setup({ encryption: 'nip44_v2' });
    const pool = Object.assign(fake, { listConnectionStatus() { throw new Error('no status'); } });
    const checked = new NwcClient(client.connection, { pool, encryption: 'nip44_v2', timeoutMs: 100 });
    await expect(checked.payInvoice(INVOICE_1000_SATS)).rejects.toMatchObject({ code: 'PUBLISH_FAILED' });
    expect(fake.published).toHaveLength(0);
  });

  it('cancels a payment immediately on close and lets a new request reuse the client', async () => {
    const { client, fake } = setup({ encryption: 'nip44_v2' });
    const payment = client.payInvoice(INVOICE_1000_SATS);
    client.close();
    await expect(payment).rejects.toMatchObject({ code: 'CLOSED' });
    expect(fake.published).toHaveLength(0);
    await expect(client.getBalance()).resolves.toMatchObject({ balanceSats: 21_000 });
    expect(fake.published).toHaveLength(1);
  });

  it('settles a payment on close even when the capability query stalls', async () => {
    const { client, fake } = setup({ encryption: 'nip44_v2' });
    fake.querySync = () => new Promise(() => undefined);
    vi.useFakeTimers();
    try {
      const result = client.payInvoice(INVOICE_1000_SATS).catch((error: unknown) => error);
      client.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(await Promise.race([result, Promise.resolve('pending')])).toMatchObject({ code: 'CLOSED' });
      expect(fake.published).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending subscription on close even if the pool later reports readiness', async () => {
    const fake = new FakePool();
    let ready: (() => void) | undefined;
    const close = vi.fn();
    fake.subscribeMany = (_relays, _filter, params) => {
      ready = params.oneose;
      return { close };
    };
    const client = new NwcClient(
      `nostr+walletconnect://${walletPubkey}?relay=wss://relay.example&secret=${clientHex}`,
      { pool: fake, encryption: 'nip44_v2', timeoutMs: 100 },
    );
    const payment = client.payInvoice(INVOICE_1000_SATS);
    await Promise.resolve();
    expect(ready).toBeTypeOf('function');
    client.close();
    ready?.();
    await expect(payment).rejects.toMatchObject({ code: 'CLOSED' });
    expect(close).toHaveBeenCalledOnce();
    expect(fake.published).toHaveLength(0);
  });

  it('keeps wallet encryption material out of serialized clients', async () => {
    const { client } = setup({ encryption: 'nip44_v2' });
    await client.getBalance();
    const { secret, walletPubkey } = client.connection;
    const sessionKey = nip44.v2.utils.getConversationKey(secret, walletPubkey);
    expect(JSON.stringify(client).includes(JSON.stringify(sessionKey))).toBe(false);
  });

  it('pays an invoice and reports fees in sats', async () => {
    const { client, handled } = setup({ encryption: 'nip44_v2' });
    expect(await client.payInvoice(`lightning:${INVOICE_1000_SATS.toUpperCase()}`)).toEqual({
      preimage: 'cd'.repeat(32),
      feesPaidSats: 2,
    });
    expect(handled[0]?.params).toEqual({ invoice: INVOICE_1000_SATS });
  });

  it('rejects a payment success response without a valid preimage', async () => {
    const { client } = setup({ encryption: 'nip44_v2', preimage: '' });
    await expect(client.payInvoice(INVOICE_1000_SATS)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('publishes once when multiple injected relays signal readiness synchronously', async () => {
    const { fake, walletKey } = setup({ encryption: 'nip44_v2' });
    const subscribe = fake.subscribeMany.bind(fake);
    fake.subscribeMany = (relays, filter, params) => {
      const subscription = subscribe(relays, filter, params);
      params.oneose?.();
      return subscription;
    };
    const client = new NwcClient(
      `nostr+walletconnect://${walletKey}?relay=wss://first.example&relay=wss://second.example&secret=${clientHex}`,
      { pool: fake, encryption: 'nip44_v2', timeoutMs: 500 },
    );
    await client.payInvoice(INVOICE_1000_SATS);
    expect(fake.published.map((publication) => publication.relays)).toEqual([['wss://first.example', 'wss://second.example']]);
    expect(fake.subs.every((sub) => sub.closed)).toBe(true);
  });

  it('surfaces wallet error codes', async () => {
    const { client } = setup({ encryption: 'nip44_v2', failPayments: true });
    await expect(client.payInvoice(INVOICE_1000_SATS)).rejects.toMatchObject({
      name: 'NwcError',
      code: 'INSUFFICIENT_BALANCE',
    });
  });

  it('falls back to NIP-04 only when the wallet advertises nothing else, with a warning', async () => {
    const { client, handled, warnings } = setup({ encryption: null });
    await client.getBalance();
    await client.getBalance();
    expect(handled.map((h) => h.scheme)).toEqual(['nip04', 'nip04']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('NIP-04');
  });

  it('fails clearly when the wallet has no info event', async () => {
    const { client, fake } = setup({ encryption: 'nip44_v2' });
    fake.stored.length = 0;
    await expect(client.getBalance()).rejects.toMatchObject({ code: 'NO_INFO' });
  });

  it('times out when the wallet never answers', async () => {
    const { fake } = setup({ encryption: 'nip44_v2', silent: true });
    const walletKey = (fake.stored[0] as Event).pubkey;
    const client = new NwcClient(
      `nostr+walletconnect://${walletKey}?relay=wss://relay.example&secret=${clientHex}`,
      { pool: fake, timeoutMs: 100 },
    );
    const error = await client.getBalance().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NwcError);
    expect((error as NwcError).code).toBe('TIMEOUT');
  });

  it('validates amounts and invoices before touching the network', async () => {
    const { client, fake } = setup({ encryption: 'nip44_v2' });
    await expect(client.makeInvoice({ amountSats: -5 })).rejects.toBeInstanceOf(RailsValidationError);
    await expect(client.makeInvoice({ amountSats: 0 })).rejects.toBeInstanceOf(RailsValidationError);
    await expect(client.makeInvoice({ amountSats: 1.5 })).rejects.toBeInstanceOf(RailsValidationError);
    await expect(client.payInvoice('not an invoice')).rejects.toBeInstanceOf(RailsValidationError);
    await expect(client.payInvoice(INVOICE_ANY_AMOUNT)).rejects.toThrow(/amountSats is required/);
    await expect(client.payInvoice(INVOICE_1000_SATS, { amountSats: 5 })).rejects.toThrow(/does not match/);
    expect(fake.published).toHaveLength(0);
  });

  it('passes an explicit amount for zero-amount invoices', async () => {
    const { client, handled } = setup({ encryption: 'nip44_v2' });
    await client.payInvoice(INVOICE_ANY_AMOUNT, { amountSats: 21 });
    expect(handled[0]?.params).toEqual({ invoice: INVOICE_ANY_AMOUNT, amount: 21_000 });
  });
});
