/**
 * Firebase Phone Auth for the sign-up OTP. Loaded on demand (dynamic import) so the offline field
 * app never downloads the Firebase SDK. Firebase is used only to prove the mobile number: the ID
 * token goes to our API, which verifies it, and the Firebase session is signed out straight away.
 */
import type { ConfirmationResult } from 'firebase/auth';

function env(name: string, fallback: string): string {
  const v = (import.meta.env as Record<string, string | undefined>)[name];
  return v?.trim() || fallback;
}

/** Firebase web config. These values are public by design (they name the project; they are not a
 * secret). VITE_FIREBASE_* variables override them per deployment. */
export const firebaseConfig = {
  apiKey: env('VITE_FIREBASE_API_KEY', 'AIzaSyAmC000JfNg6qE-_8UsIhqsx3fma1lbk_4'),
  authDomain: env('VITE_FIREBASE_AUTH_DOMAIN', 'dishari-auth.firebaseapp.com'),
  projectId: env('VITE_FIREBASE_PROJECT_ID', 'dishari-auth'),
  storageBucket: env('VITE_FIREBASE_STORAGE_BUCKET', 'dishari-auth.firebasestorage.app'),
  messagingSenderId: env('VITE_FIREBASE_MESSAGING_SENDER_ID', '19914909920'),
  appId: env('VITE_FIREBASE_APP_ID', '1:19914909920:web:a0b36c5f5adc898f1f8885'),
  measurementId: env('VITE_FIREBASE_MEASUREMENT_ID', 'G-V46HT24L9C'),
};

/** Starts downloading the SDK chunks without initialising anything (no network calls to Firebase). */
export function preloadFirebaseAuth(): void {
  void import('firebase/app').catch(() => undefined);
  void import('firebase/auth').catch(() => undefined);
}

async function loadAuth() {
  const [{ getApps, initializeApp }, m] = await Promise.all([import('firebase/app'), import('firebase/auth')]);
  const app = getApps()[0] ?? initializeApp(firebaseConfig);
  return { auth: m.getAuth(app), m };
}

/** One SMS request in flight: confirm the typed code with it to get the ID token. */
export interface OtpSession {
  confirm(code: string): Promise<string>;
}

/**
 * Sends the SMS code to `e164` (+8801XXXXXXXXX) after an invisible reCAPTCHA check rendered into
 * `container`. `lang` ('bn' | 'en') sets the SMS and reCAPTCHA language.
 */
export async function sendOtp(e164: string, container: HTMLElement, lang: string): Promise<OtpSession> {
  const { auth, m } = await loadAuth();
  auth.languageCode = lang;
  // A fresh element per attempt: reCAPTCHA cannot render twice into the same node.
  container.replaceChildren();
  const host = document.createElement('div');
  container.append(host);
  const verifier = new m.RecaptchaVerifier(auth, host, { size: 'invisible' });
  let confirmation: ConfirmationResult;
  try {
    confirmation = await m.signInWithPhoneNumber(auth, e164, verifier);
  } finally {
    verifier.clear();
  }
  return {
    async confirm(code) {
      const credential = await confirmation.confirm(code);
      // Minted by this sign-in, so its auth_time is now (the API accepts only recent proofs).
      const idToken = await credential.user.getIdToken();
      await m.signOut(auth).catch(() => undefined);
      return idToken;
    },
  };
}

/** The Firebase error code (auth/...) of a failed send or confirm, if any. */
export function firebaseErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('auth/') ? code : null;
}
