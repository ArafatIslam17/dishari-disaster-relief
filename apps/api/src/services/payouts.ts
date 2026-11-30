import { randomBytes } from 'node:crypto';

/**
 * Outgoing payouts (bank transfers, MFS disbursements), provider-independent.
 *
 * SSLCommerz is an incoming-payment gateway: it collects donations and settles them to the
 * merchant's bank account. It has no API that sends money to a third-party bank account or wallet,
 * so Dishari never assumes it can. Every outgoing transfer goes through a PayoutProvider adapter:
 *
 *  - `sandbox` (built in): simulates a provider for development and tests. It moves no money, every
 *    reference it issues starts with "SBX-", and every withdrawal it handles is stored with
 *    provider_mode = 'sandbox' so the UI can say so. It is off when NODE_ENV=production unless
 *    PAYOUT_SANDBOX=true is set on purpose (a staging deployment).
 *  - live adapters (bank BEFTN/NPSB through a partner bank, bKash B2C disbursement, Nagad
 *    disbursement, Rocket) need a merchant agreement and credentials. None is configured in this
 *    repository; their rails report `not_configured` and a withdrawal to them cannot execute.
 *
 * A provider's `submit` only *accepts* an instruction. Money counts as paid out only after `status`
 * reports `successful`, or an authorised reconciliation records it; never on submit.
 */
export type PayoutRail = 'bank' | 'bkash' | 'nagad' | 'rocket';
export type RailState = 'not_configured' | 'sandbox_only' | 'production_enabled';

export interface PayoutInstruction {
  withdrawalId: string;
  amountPaisa: number;
  rail: PayoutRail;
  accountHolder: string;
  /** Decrypted only for this call; adapters must never log it. */
  accountNumber: string;
  bankName: string | null;
  branch: string | null;
  routingNumber: string | null;
  purpose: string;
}

export interface SubmitResult {
  accepted: boolean;
  providerRef: string | null;
  /** Fee the provider reported for this transfer, in paisa (0 when none was reported). */
  feePaisa: number;
  message: string | null;
}

export interface StatusResult {
  state: 'pending' | 'successful' | 'failed' | 'reversed';
  reason: string | null;
}

export interface PayoutProvider {
  readonly id: string;
  readonly mode: 'sandbox' | 'live';
  readonly rails: readonly PayoutRail[];
  submit(instruction: PayoutInstruction): Promise<SubmitResult>;
  status(providerRef: string): Promise<StatusResult>;
}

export interface RailInfo {
  rail: PayoutRail;
  state: RailState;
  provider: string | null;
}

export const PAYOUT_RAILS: readonly PayoutRail[] = ['bank', 'bkash', 'nagad', 'rocket'];

export class PayoutRegistry {
  constructor(private readonly providers: PayoutProvider[]) {}

  /** The provider that would carry a transfer on this rail, live ones first. */
  forRail(rail: PayoutRail): PayoutProvider | null {
    return this.providers.find((p) => p.mode === 'live' && p.rails.includes(rail)) ?? this.providers.find((p) => p.rails.includes(rail)) ?? null;
  }

  byId(id: string): PayoutProvider | null {
    return this.providers.find((p) => p.id === id) ?? null;
  }

  rails(): RailInfo[] {
    return PAYOUT_RAILS.map((rail) => {
      const p = this.forRail(rail);
      return { rail, provider: p?.id ?? null, state: !p ? 'not_configured' : p.mode === 'live' ? 'production_enabled' : 'sandbox_only' };
    });
  }
}

/**
 * Simulated provider, deterministic so tests can drive every branch:
 *  - an account number ending in "0000" is refused at submit (invalid account);
 *  - one ending in "9999" is accepted, then reported failed (a closed wallet);
 *  - anything else is accepted, then reported successful on the first status check.
 */
export class SandboxPayoutProvider implements PayoutProvider {
  readonly id = 'sandbox';
  readonly mode = 'sandbox' as const;
  readonly rails: readonly PayoutRail[] = PAYOUT_RAILS;
  private readonly outcomes = new Map<string, StatusResult>();

  async submit(i: PayoutInstruction): Promise<SubmitResult> {
    if (i.accountNumber.endsWith('0000')) return { accepted: false, providerRef: null, feePaisa: 0, message: 'sandbox: account rejected' };
    const ref = `SBX-${randomBytes(6).toString('hex').toUpperCase()}`;
    this.outcomes.set(ref, i.accountNumber.endsWith('9999') ? { state: 'failed', reason: 'sandbox: beneficiary account closed' } : { state: 'successful', reason: null });
    return { accepted: true, providerRef: ref, feePaisa: 0, message: null };
  }

  async status(providerRef: string): Promise<StatusResult> {
    // A reference from before a restart is unknown to this in-memory simulator: it stays pending,
    // so only an authorised reconciliation can close it. Nothing is ever assumed successful.
    return this.outcomes.get(providerRef) ?? { state: 'pending', reason: null };
  }
}

export function createPayoutRegistry(options: { nodeEnv: string; sandbox: boolean | undefined }): PayoutRegistry {
  const allowSandbox = options.sandbox ?? options.nodeEnv !== 'production';
  return new PayoutRegistry(allowSandbox ? [new SandboxPayoutProvider()] : []);
}

/** The rail a destination pays through. */
export function railOf(kind: string, mfsProvider: string | null): PayoutRail {
  return kind === 'mfs' ? ((mfsProvider ?? 'bkash') as PayoutRail) : 'bank';
}
