'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth/AuthProvider';
import { homeFor } from '@/lib/auth/roles';

/** "/" sends each role to its start screen. */
export default function Home() {
  const { session } = useAuth();
  const router = useRouter();
  useEffect(() => { if (session) router.replace(homeFor(session.user.role)); }, [session, router]);
  return null;
}
