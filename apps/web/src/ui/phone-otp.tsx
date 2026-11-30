import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleCheck, MessageSquareText, Pencil, RotateCw } from 'lucide-react';
import { preloadFirebaseAuth, sendOtp, type OtpSession } from '../auth/firebase';
import { OTP_LENGTH, OTP_RESEND_SECONDS, cleanOtp, otpErrorKey } from '../auth/otp';
import { Notice, TextField } from './kit';

export type OtpPhase = 'idle' | 'sending' | 'sent' | 'verifying' | 'verified';

export interface PhoneOtp {
  phase: OtpPhase;
  /** The +880 number the current code was sent to. */
  sentTo: string | null;
  code: string;
  setCode(v: string): void;
  secondsLeft: number;
  /** An otp.errors key, or null. */
  error: string | null;
  recaptchaRef: RefObject<HTMLDivElement | null>;
  /** Sends (or re-sends) the SMS code. Resolves false and sets `error` on failure. */
  send(e164: string): Promise<boolean>;
  /** Confirms the typed code; resolves the Firebase ID token, or null and sets `error`. */
  verify(): Promise<string | null>;
  /** Forgets the code and any proof (the number changed, or the server refused the proof). */
  reset(): void;
}

export function usePhoneOtp(): PhoneOtp {
  const { i18n } = useTranslation();
  const recaptchaRef = useRef<HTMLDivElement | null>(null);
  const session = useRef<OtpSession | null>(null);
  const token = useRef<string | null>(null);
  const [phase, setPhase] = useState<OtpPhase>('idle');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCodeState] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  // Start fetching the SDK while the person fills in the form, so "Send code" is quick on 2G/3G.
  useEffect(() => {
    preloadFirebaseAuth();
  }, []);

  useEffect(() => {
    if (resendAt === 0) return;
    const id = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= resendAt) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [resendAt]);

  const send = useCallback(
    async (e164: string) => {
      const container = recaptchaRef.current;
      if (!container) return false;
      setError(null);
      setPhase('sending');
      try {
        session.current = await sendOtp(e164, container, i18n.language.startsWith('bn') ? 'bn' : 'en');
        token.current = null;
        setSentTo(e164);
        setCodeState('');
        const t = Date.now();
        setNow(t);
        setResendAt(t + OTP_RESEND_SECONDS * 1000);
        setPhase('sent');
        return true;
      } catch (err) {
        setError(otpErrorKey(err));
        setPhase(session.current ? 'sent' : 'idle');
        return false;
      }
    },
    [i18n],
  );

  const verify = useCallback(async () => {
    if (token.current) return token.current;
    if (!session.current) return null;
    if (code.length !== OTP_LENGTH) {
      setError('enter_code');
      return null;
    }
    setError(null);
    setPhase('verifying');
    try {
      token.current = await session.current.confirm(code);
      setPhase('verified');
      return token.current;
    } catch (err) {
      setError(otpErrorKey(err));
      setPhase('sent');
      return null;
    }
  }, [code]);

  const reset = useCallback(() => {
    session.current = null;
    token.current = null;
    setPhase('idle');
    setSentTo(null);
    setCodeState('');
    setError(null);
    setResendAt(0);
  }, []);

  return {
    phase,
    sentTo,
    code,
    setCode: (v) => setCodeState(cleanOtp(v)),
    secondsLeft: Math.max(0, Math.ceil((resendAt - now) / 1000)),
    error,
    recaptchaRef,
    send,
    verify,
    reset,
  };
}

/** Local display of +8801XXXXXXXXX as 01XXX-XXXXXX. */
function displayPhone(e164: string): string {
  const local = `0${e164.slice(4)}`;
  return `${local.slice(0, 5)}-${local.slice(5)}`;
}

/**
 * The OTP step under the mobile number field: the invisible reCAPTCHA host, then (once a code is
 * sent) where it went, the 6-digit code box, the resend countdown and a way to change the number.
 */
export function OtpPanel({ otp, onChangeNumber }: { otp: PhoneOtp; onChangeNumber(): void }) {
  const { t } = useTranslation();
  const headingId = useId();
  const showCode = otp.phase === 'sent' || otp.phase === 'verifying' || otp.phase === 'verified';
  const codeError = otp.error === 'wrong_code' || otp.error === 'enter_code';
  const resend = () => {
    if (otp.sentTo) void otp.send(otp.sentTo);
  };
  return (
    <>
      <div ref={otp.recaptchaRef} className="otp-recaptcha" />
      {otp.error && !(showCode && codeError) && <Notice tone="error">{t(`otp.errors.${otp.error}`)}</Notice>}
      {showCode && otp.sentTo && (
        <section className="otp-panel" aria-labelledby={headingId}>
          <div className="otp-head">
            <span className="menu-icon tone-tile-sky" aria-hidden>
              {otp.phase === 'verified' ? <CircleCheck size={18} /> : <MessageSquareText size={18} />}
            </span>
            <p id={headingId} aria-live="polite">
              {t(otp.phase === 'verified' ? 'otp.verified' : 'otp.sentTo', { phone: displayPhone(otp.sentTo) })}
            </p>
          </div>
          {otp.phase !== 'verified' && (
            <>
              <TextField
                label={t('otp.code')}
                name="otp"
                className="otp-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={OTP_LENGTH}
                spellCheck={false}
                placeholder="••••••"
                value={otp.code}
                onChange={(e) => otp.setCode(e.target.value)}
                disabled={otp.phase === 'verifying'}
                help={t('otp.codeHelp')}
                error={codeError && otp.error ? t(`otp.errors.${otp.error}`) : undefined}
                autoFocus
              />
              <div className="otp-actions">
                {otp.secondsLeft > 0 ? (
                  <span className="help">{t('otp.resendIn', { seconds: otp.secondsLeft })}</span>
                ) : (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={resend}>
                    <RotateCw size={16} aria-hidden />
                    {t('otp.resend')}
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" onClick={onChangeNumber}>
                  <Pencil size={16} aria-hidden />
                  {t('otp.changeNumber')}
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </>
  );
}
