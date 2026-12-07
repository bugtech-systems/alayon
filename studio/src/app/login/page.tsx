'use client';
// Sign in with an Alayon POS account (email with password or PIN). The AI API
// checks it against the POS and issues a Studio token; no POS password is kept.
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { KeyRound, Loader2, Sparkles } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { homeFor } from '@/lib/auth/roles';
import { ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Field } from '@/components/ui/Field';
import { Card } from '@/components/ui/Card';
import { cn } from '@/lib/cn';

type Method = 'password' | 'pin';

function messageFor(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'That POS email and password or PIN do not match.';
    if (e.status === 503 || e.status === 502) return 'The POS or the AI API cannot be reached right now. Try again in a minute.';
    if (e.status === 404) return 'POS sign-in is not set up on this server (POS_API_URL is empty).';
    if (e.status === 429) return 'Too many attempts. Wait a minute and try again.';
    return e.message;
  }
  return 'Sign-in failed. Check your connection and try again.';
}

function LoginForm() {
  const { ready, session, signIn } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const [method, setMethod] = useState<Method>('password');
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const next = params.get('next');
  useEffect(() => {
    if (ready && session) router.replace(next && next.startsWith('/') && !next.startsWith('//') ? next : homeFor(session.user.role));
  }, [ready, session, router, next]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(method === 'pin' ? { email, pin: secret } : { email, password: secret });
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  const pinInvalid = method === 'pin' && secret.length > 0 && !/^\d{4,8}$/.test(secret);

  return (
    <main className="min-h-dvh grid place-items-center p-4">
      <Card className="w-full max-w-sm edge-light animate-up">
        <div className="p-6 space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-brand-300 to-brand-600 grid place-items-center text-accent-fg">
              <Sparkles size={18} aria-hidden />
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight">Alayon AI Studio</h1>
              <p className="text-xs text-muted">Sign in with your Alayon POS account</p>
            </div>
          </div>

          <div role="radiogroup" aria-label="Sign in with" className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-surface-2 border border-border">
            {(['password', 'pin'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={method === m}
                onClick={() => { setMethod(m); setSecret(''); }}
                className={cn('h-8 rounded-md text-xs font-medium', method === m ? 'bg-surface-3 text-foreground' : 'text-muted hover:text-foreground')}
              >
                {m === 'password' ? 'Password' : 'PIN'}
              </button>
            ))}
          </div>

          <form onSubmit={submit} className="space-y-4" noValidate>
            <Field label="POS email">
              {(p) => <Input {...p} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />}
            </Field>
            <Field
              label={method === 'pin' ? 'PIN' : 'Password'}
              hint={method === 'pin' ? '4 to 8 digits, the same PIN you use on the POS' : undefined}
              error={pinInvalid ? 'A PIN is 4 to 8 digits.' : null}
            >
              {(p) => (
                <Input
                  {...p}
                  type="password"
                  inputMode={method === 'pin' ? 'numeric' : undefined}
                  autoComplete={method === 'pin' ? 'one-time-code' : 'current-password'}
                  required
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
              )}
            </Field>
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
            <Button type="submit" className="w-full" disabled={busy || !email || !secret || pinInvalid}>
              {busy ? <Loader2 size={15} className="animate-spin" /> : <KeyRound size={15} />}
              Sign in
            </Button>
          </form>
          <p className="text-[11px] text-muted-2">
            Owners and admins can train the agent. Cashiers and dispatchers can chat with it and rate replies.
          </p>
        </div>
      </Card>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
