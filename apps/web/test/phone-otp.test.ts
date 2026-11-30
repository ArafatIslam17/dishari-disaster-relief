// Sign-up OTP helpers: code clean-up, Firebase error mapping, and that every message exists in both languages.
import { describe, expect, it } from 'vitest';
import { toE164Phone } from '@relief/shared';
import { bn } from '../src/i18n/bn';
import { en } from '../src/i18n/en';
import { firebaseConfig } from '../src/auth/firebase';
import { cleanOtp, localIssues, otpErrorKey } from '../src/auth/otp';

describe('sign-up OTP', () => {
  it('sends Bangladeshi numbers to Firebase in +880 form', () => {
    expect(toE164Phone('01712345678')).toBe('+8801712345678');
    expect(toE164Phone('০১৭১২৩৪৫৬৭৮')).toBe('+8801712345678');
    expect(toE164Phone('+880 1712-345678')).toBe('+8801712345678');
    expect(toE164Phone('01212345678')).toBeNull();
  });

  it('keeps six ASCII digits of a typed or pasted code', () => {
    expect(cleanOtp('12 34 56')).toBe('123456');
    expect(cleanOtp('১২৩৪৫৬')).toBe('123456');
    expect(cleanOtp('1234567')).toBe('123456');
    expect(cleanOtp('code: 98-76')).toBe('9876');
  });

  it('maps Firebase errors to messages a person can act on', () => {
    expect(otpErrorKey({ code: 'auth/invalid-verification-code' })).toBe('wrong_code');
    expect(otpErrorKey({ code: 'auth/code-expired' })).toBe('code_expired');
    expect(otpErrorKey({ code: 'auth/too-many-requests' })).toBe('too_many');
    expect(otpErrorKey({ code: 'auth/billing-not-enabled' })).toBe('unavailable');
    expect(otpErrorKey(new Error('boom'))).toBe('failed');
  });

  it('turns local schema issues into field messages, first one per field', () => {
    expect(
      localIssues([
        { path: ['coordinator', 'mobile'], message: 'invalid_phone' },
        { path: ['coordinator', 'mobile'], message: 'second' },
        { path: ['fullName'], message: 'too_small' },
      ]),
    ).toEqual({ 'coordinator.mobile': 'invalid_phone', fullName: 'too_small' });
  });

  it('has every OTP message in English and Bangla', () => {
    const keys = ['enter_code', 'wrong_code', 'code_expired', 'invalid_phone', 'too_many', 'captcha', 'network', 'unavailable', 'failed'] as const;
    for (const k of keys) {
      expect(en.otp.errors[k]).toBeTruthy();
      expect(bn.otp.errors[k]).toBeTruthy();
    }
    for (const k of ['phone_mismatch', 'phone_verification_invalid', 'phone_verification_expired', 'phone_verification_unavailable'] as const) {
      expect(en.errors[k]).toBeTruthy();
      expect(bn.errors[k]).toBeTruthy();
    }
  });

  it('defaults to the dishari-auth Firebase project', () => {
    expect(firebaseConfig.projectId).toBe('dishari-auth');
    expect(firebaseConfig.authDomain).toBe('dishari-auth.firebaseapp.com');
  });
});
