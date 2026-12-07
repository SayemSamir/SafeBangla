import React, { useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Lock,
  LogOut,
  ShieldCheck,
  UserPlus,
  X
} from 'lucide-react';

type AuthMode = 'login' | 'claim_admin' | 'passcode' | 'register';

export const StaffAuthModal: React.FC = () => {
  const {
    authModalOpen,
    setAuthModalOpen,
    authUser,
    authStatus,
    claimAdmin,
    loginStaff,
    loginWithPasscode,
    registerCitizen,
    logoutStaff,
    t
  } = useApp();

  const [mode, setMode] = useState<AuthMode>(
    !authStatus.adminClaimed ? 'claim_admin' : 'login'
  );
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passcode, setPasscode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authModalOpen) return;
    setError(null);
    if (!authStatus.adminClaimed) {
      setMode('claim_admin');
    } else if (mode === 'claim_admin') {
      setMode('login');
    }
  }, [authModalOpen, authStatus.adminClaimed]);

  if (!authModalOpen) return null;

  const resetForm = () => {
    setName('');
    setEmail('');
    setPassword('');
    setPasscode('');
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      let res;
      if (mode === 'claim_admin') {
        res = await claimAdmin({ name, email, password });
      } else if (mode === 'passcode') {
        res = await loginWithPasscode(passcode);
      } else if (mode === 'register') {
        res = await registerCitizen({ name, email, password });
      } else {
        res = await loginStaff({ email, password });
      }

      if (!res.ok) {
        setError(res.error || 'Authentication failed.');
      } else {
        resetForm();
        setAuthModalOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="relative w-full max-w-md bg-[#0F172A] border border-cyan-500/40 rounded-2xl shadow-2xl overflow-hidden text-slate-100">
        {/* Header */}
        <div className="flex items-center justify-between p-4 bg-gradient-to-r from-slate-900 via-cyan-950/50 to-slate-900 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/15 border border-cyan-500/40 text-cyan-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white font-mono">
                {authUser
                  ? t('Active Staff Session', 'সক্রিয় স্টাফ সেশন')
                  : !authStatus.adminClaimed
                    ? t('First-Run Admin Setup', 'প্রথম অ্যাডমিন অ্যাকাউন্ট তৈরি')
                    : t('Authorized Staff Sign In', 'অনুমোদিত স্টাফ সাইন ইন')}
              </h2>
              <p className="text-[11px] text-slate-400">
                {t(
                  'Citizens never need an account to send SOS or track rescues.',
                  'নাগরিকদের এসওএস বা ট্র্যাকিংয়ের জন্য লগইনের প্রয়োজন নেই।'
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setAuthModalOpen(false)}
            className="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {authUser ? (
          <div className="p-5 space-y-4 text-xs">
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
              <div className="flex items-center gap-2 text-emerald-400 font-semibold">
                <CheckCircle2 className="w-4 h-4" />
                <span>{t('Signed in with server-verified session', 'সার্ভার-যাচাইকৃত সেশন চালু')}</span>
              </div>
              <div className="text-white font-bold text-sm">{authUser.name}</div>
              <div className="text-slate-400 font-mono">{authUser.email}</div>
              <div className="pt-1">
                <span className="inline-block px-2.5 py-0.5 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-300 font-mono uppercase text-[11px]">
                  {authUser.role.replace(/_/g, ' ')}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setAuthModalOpen(false)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer"
              >
                {t('Close', 'বন্ধ করুন')}
              </button>
              <button
                type="button"
                onClick={async () => {
                  await logoutStaff();
                  setAuthModalOpen(false);
                }}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{t('Sign Out', 'সাইন আউট')}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="p-5 space-y-4 text-xs">
            {/* Mode Switch Tabs */}
            <div className="flex flex-wrap gap-1.5 bg-slate-900 p-1 rounded-xl border border-slate-800">
              {!authStatus.adminClaimed && (
                <button
                  type="button"
                  onClick={() => {
                    setMode('claim_admin');
                    setError(null);
                  }}
                  className={`flex-1 py-1.5 px-2 rounded-lg font-semibold transition-colors cursor-pointer ${
                    mode === 'claim_admin'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {t('Claim Admin', 'অ্যাডমিন তৈরি')}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`flex-1 py-1.5 px-2 rounded-lg font-semibold transition-colors cursor-pointer ${
                  mode === 'login' ? 'bg-cyan-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                {t('Staff Login', 'স্টাফ লগইন')}
              </button>
              {authStatus.envPasscodeConfigured && (
                <button
                  type="button"
                  onClick={() => {
                    setMode('passcode');
                    setError(null);
                  }}
                  className={`flex-1 py-1.5 px-2 rounded-lg font-semibold transition-colors cursor-pointer ${
                    mode === 'passcode'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {t('Passcode', 'পাসকোড')}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={`flex-1 py-1.5 px-2 rounded-lg font-semibold transition-colors cursor-pointer ${
                  mode === 'register'
                    ? 'bg-cyan-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {t('Citizen Sign Up', 'নাগরিক অ্যাকাউন্ট')}
              </button>
            </div>

            {mode === 'claim_admin' && (
              <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-500/40 text-amber-200 text-[11px]">
                {t(
                  'One-time setup: Create the initial Super Admin account to manage responder accounts and dispatch operations. Once claimed, this setup locks permanently.',
                  'এককালীন সেটআপ: উদ্ধারকারী ও অপারেশন পরিচালনার জন্য প্রথম সুপার অ্যাডমিন অ্যাকাউন্ট তৈরি করুন।'
                )}
              </div>
            )}

            {error && (
              <div className="p-3 rounded-xl bg-red-950/60 border border-red-500/40 text-red-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-3">
              {mode === 'passcode' ? (
                <div>
                  <label className="block text-slate-300 mb-1 font-medium">
                    {t('Server Command Passcode', 'সার্ভার কমান্ড পাসকোড')}
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="password"
                      required
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                      placeholder="Enter RESQ_ADMIN_PASSCODE"
                      className="w-full min-h-[42px] bg-slate-900 border border-slate-700 rounded-xl pl-9 pr-3 text-white font-mono focus:outline-none focus:border-cyan-400"
                    />
                  </div>
                </div>
              ) : (
                <>
                  {(mode === 'claim_admin' || mode === 'register') && (
                    <div>
                      <label className="block text-slate-300 mb-1 font-medium">
                        {t('Full Name', 'পূর্ণ নাম')} *
                      </label>
                      <input
                        type="text"
                        required
                        minLength={2}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="e.g. Duty Commander"
                        className="w-full min-h-[42px] bg-slate-900 border border-slate-700 rounded-xl px-3 text-white focus:outline-none focus:border-cyan-400"
                      />
                    </div>
                  )}

                  <div>
                    <label className="block text-slate-300 mb-1 font-medium">
                      {t('Email Address', 'ইমেইল ঠিকানা')} *
                    </label>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="commander@resq-bd.org"
                      className="w-full min-h-[42px] bg-slate-900 border border-slate-700 rounded-xl px-3 text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div>
                    <label className="block text-slate-300 mb-1 font-medium">
                      {t('Password', 'পাসওয়ার্ড')} *
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="password"
                        required
                        minLength={mode === 'login' ? 1 : 10}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={
                          mode === 'login'
                            ? 'Enter your password'
                            : 'Min 10 chars, letters + number/symbol'
                        }
                        className="w-full min-h-[42px] bg-slate-900 border border-slate-700 rounded-xl pl-9 pr-3 text-white focus:outline-none focus:border-cyan-400"
                      />
                    </div>
                  </div>
                </>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full min-h-[44px] rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-white font-bold flex items-center justify-center gap-2 cursor-pointer"
              >
                {mode === 'claim_admin' || mode === 'register' ? (
                  <UserPlus className="w-4 h-4" />
                ) : (
                  <ShieldCheck className="w-4 h-4" />
                )}
                <span>
                  {submitting
                    ? t('Verifying...', 'যাচাই হচ্ছে...')
                    : mode === 'claim_admin'
                      ? t('Create Super Admin Account', 'সুপার অ্যাডমিন তৈরি করুন')
                      : mode === 'register'
                        ? t('Create Citizen Account', 'নাগরিক অ্যাকাউন্ট খুলুন')
                        : t('Sign In Securely', 'সাইন ইন করুন')}
                </span>
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
