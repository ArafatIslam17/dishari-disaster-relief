// Pure helpers for the sign-up OTP step (no React, no Firebase SDK): safe to unit-test in Node.
import { firebaseErrorCode } from './firebase';

/** Seconds before "Resend code" is offered again. */
export const OTP_RESEND_SECONDS = 60;
export const OTP_LENGTH = 6;

/** Firebase error codes grouped into the messages a person can act on (keys under otp.errors). */
export function otpErrorKey(err: unknown): string {
  switch (firebaseErrorCode(err)) {
    case 'auth/invalid-phone-number':
    case 'auth/missing-phone-number':
      return 'invalid_phone';
    case 'auth/invalid-verification-code':
    case 'auth/missing-verification-code':
      return 'wrong_code';
    case 'auth/code-expired':
    case 'auth/session-expired':
      return 'code_expired';
    case 'auth/too-many-requests':
    case 'auth/quota-exceeded':
      return 'too_many';
    case 'auth/captcha-check-failed':
    case 'auth/invalid-app-credential':
    case 'auth/missing-app-credential':
      return 'captcha';
    case 'auth/network-request-failed':
      return 'network';
    case 'auth/operation-not-allowed':
    case 'auth/billing-not-enabled':
    case 'auth/unauthorized-domain':
    case 'auth/invalid-api-key':
    case 'auth/app-not-authorized':
      return 'unavailable';
    default:
      return 'failed';
  }
}

/** Field messages from a local schema check, in the same shape as issuesOf() gives for a 400. */
export function localIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of issues) {
    const path = i.path.map(String).join('.');
    if (!(path in out)) out[path] = i.message;
  }
  return out;
}

/** API answers that mean the phone proof itself was refused: the person must request a new code. */
export const PROOF_REFUSED = new Set(['phone_verification_invalid', 'phone_verification_expired', 'phone_mismatch']);

/** Keeps ASCII digits only (Bangla digits ০-৯ become 0-9), at most six. */
export function cleanOtp(input: string): string {
  return input
    .replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6))
    .replace(/\D/g, '')
    .slice(0, OTP_LENGTH);
}
