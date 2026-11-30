import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { normalisePhone } from '@relief/shared';
import { AppError } from '../lib/errors.js';

/** Google's public keys for Firebase Auth ID tokens, as a JWK set (rotated by Google; cached by jose). */
export const FIREBASE_ID_TOKEN_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

/** An OTP must have been confirmed this recently for the token to count as proof of the number. */
export const PHONE_VERIFICATION_MAX_AGE_SECONDS = 10 * 60;

export interface VerifiedPhone {
  /** Firebase user id of the phone credential. */
  uid: string;
  /** The verified number in the app's stored form, 01XXXXXXXXX. */
  mobile: string;
  /** When the one-time code was confirmed. */
  verifiedAt: Date;
}

export interface PhoneVerifier {
  /** Checks a Firebase ID token and returns the phone number it proves. Throws AppError otherwise. */
  verify(idToken: string): Promise<VerifiedPhone>;
}

interface FirebaseClaims extends JWTPayload {
  auth_time?: number;
  phone_number?: string;
  firebase?: { sign_in_provider?: string };
}

const invalid = (reason: string) => new AppError(401, 'phone_verification_invalid', undefined, { reason });

/**
 * Verifies Firebase Auth ID tokens the way the Admin SDK does, without a service account:
 * RS256 signature by one of Google's current keys, `aud` = project id,
 * `iss` = https://securetoken.google.com/<project id>, unexpired, issued and authenticated in the
 * past, a non-empty `sub`, sign-in by phone, a Bangladeshi `phone_number`, and an OTP confirmed
 * within the last 10 minutes.
 */
export function createFirebasePhoneVerifier(
  projectId: string,
  options: { now(): Date; keys?: JWTVerifyGetKey; maxAgeSeconds?: number },
): PhoneVerifier {
  const keys = options.keys ?? createRemoteJWKSet(new URL(FIREBASE_ID_TOKEN_JWKS_URL), { timeoutDuration: 5000 });
  const maxAge = options.maxAgeSeconds ?? PHONE_VERIFICATION_MAX_AGE_SECONDS;
  const issuer = `https://securetoken.google.com/${projectId}`;

  return {
    async verify(idToken) {
      const now = options.now();
      let claims: FirebaseClaims;
      try {
        const verified = await jwtVerify<FirebaseClaims>(idToken, keys, {
          algorithms: ['RS256'],
          audience: projectId,
          issuer,
          currentDate: now,
          clockTolerance: 30,
          requiredClaims: ['sub', 'iat', 'exp', 'auth_time'],
        });
        claims = verified.payload;
      } catch (err) {
        // Google's key endpoint was unreachable: the token was not judged, so do not call it invalid.
        if (err instanceof errors.JWKSTimeout || !(err instanceof errors.JOSEError)) {
          throw new AppError(503, 'phone_verification_unavailable');
        }
        if (err instanceof errors.JWTExpired) throw new AppError(401, 'phone_verification_expired');
        throw invalid(err.code);
      }

      const nowSeconds = Math.floor(now.getTime() / 1000);
      if (!claims.sub) throw invalid('no_subject');
      if (typeof claims.auth_time !== 'number' || claims.auth_time > nowSeconds + 30) throw invalid('auth_time_future');
      if (nowSeconds - claims.auth_time > maxAge) throw new AppError(401, 'phone_verification_expired');
      if (claims.firebase?.sign_in_provider !== 'phone') throw invalid('not_phone_sign_in');
      const mobile = claims.phone_number ? normalisePhone(claims.phone_number) : null;
      if (!mobile) throw invalid('no_bd_phone_number');
      return { uid: claims.sub, mobile, verifiedAt: new Date(claims.auth_time * 1000) };
    },
  };
}
