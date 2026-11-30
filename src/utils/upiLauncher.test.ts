import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPlatformContext,
  isSafeRedirectUrl,
  selectUpiLaunchUrl,
  type UpiLaunchTargets,
} from './upiLauncher';

const SAMPLE_TARGETS: UpiLaunchTargets = {
  generic: 'upi://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
  phonepe: 'phonepe://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
  gpay: 'tez://upi/pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
  paytm: 'paytmmp://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
  bhim: 'upi://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
  android_intents: {
    generic: 'upi://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order',
    phonepe:
      'intent://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order#Intent;scheme=upi;package=com.phonepe.app;end',
    gpay: 'intent://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end',
    paytm:
      'intent://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order#Intent;scheme=upi;package=net.one97.paytm;end',
    bhim: 'intent://pay?pa=7667021900%40fam&pn=Xorvila&am=250.00&cu=INR&tr=XVP123&tn=Order#Intent;scheme=upi;package=in.org.npci.upiapp;end',
  },
};

test('selectUpiLaunchUrl chooses explicit Android package intents for PhonePe, Paytm, GPay, and BHIM', () => {
  const android = detectPlatformContext('Mozilla/5.0 (Linux; Android 14; Pixel 8)', false);
  assert.equal(android.isAndroid, true);
  assert.equal(android.isMobile, true);

  const phonepeUrl = selectUpiLaunchUrl({
    paymentId: 'pay_test',
    app: 'phonepe',
    targets: SAMPLE_TARGETS,
    platform: android,
  });
  const paytmUrl = selectUpiLaunchUrl({
    paymentId: 'pay_test',
    app: 'paytm',
    targets: SAMPLE_TARGETS,
    platform: android,
  });
  const bhimUrl = selectUpiLaunchUrl({
    paymentId: 'pay_test',
    app: 'bhim',
    targets: SAMPLE_TARGETS,
    platform: android,
  });
  const gpayUrl = selectUpiLaunchUrl({
    paymentId: 'pay_test',
    app: 'gpay',
    targets: SAMPLE_TARGETS,
    platform: android,
  });

  assert.ok(phonepeUrl?.includes('package=com.phonepe.app'));
  assert.ok(paytmUrl?.includes('package=net.one97.paytm'));
  assert.ok(bhimUrl?.includes('package=in.org.npci.upiapp'));
  assert.ok(gpayUrl?.includes('package=com.google.android.apps.nbu.paisa.user'));
  assert.ok(phonepeUrl?.includes('am=250.00'));
  assert.ok(phonepeUrl?.includes('tr=XVP123'));
});

test('selectUpiLaunchUrl uses native iOS deep-link schemes', () => {
  const ios = detectPlatformContext('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)', false);
  assert.equal(ios.isIos, true);
  assert.equal(ios.isAndroid, false);

  assert.ok(
    selectUpiLaunchUrl({ paymentId: 'pay_test', app: 'phonepe', targets: SAMPLE_TARGETS, platform: ios })?.startsWith(
      'phonepe://pay?'
    )
  );
  assert.ok(
    selectUpiLaunchUrl({ paymentId: 'pay_test', app: 'gpay', targets: SAMPLE_TARGETS, platform: ios })?.startsWith(
      'tez://upi/pay?'
    )
  );
  assert.ok(
    selectUpiLaunchUrl({ paymentId: 'pay_test', app: 'paytm', targets: SAMPLE_TARGETS, platform: ios })?.startsWith(
      'paytmmp://pay?'
    )
  );
  assert.ok(
    selectUpiLaunchUrl({ paymentId: 'pay_test', app: 'bhim', targets: SAMPLE_TARGETS, platform: ios })?.startsWith(
      'upi://pay?'
    )
  );
});

test('isSafeRedirectUrl permits http/https and safe relative paths while rejecting XSS protocols', () => {
  assert.equal(isSafeRedirectUrl('https://merchant.example.com/callback?status=paid'), true);
  assert.equal(isSafeRedirectUrl('http://localhost:3000/wallet'), true);
  assert.equal(isSafeRedirectUrl('/orders/XVP-123'), true);

  assert.equal(isSafeRedirectUrl('javascript:alert(1)'), false);
  assert.equal(isSafeRedirectUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeRedirectUrl('//evil.example.com/phish'), false);
  assert.equal(isSafeRedirectUrl(''), false);
  assert.equal(isSafeRedirectUrl(null), false);
});
