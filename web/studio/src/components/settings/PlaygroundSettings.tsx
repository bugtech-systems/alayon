'use client';

import { useState } from 'react';
import { readPlaygroundOptions, savePlaygroundOptions } from '@/lib/playgroundOptions';
import { RunOptions } from '@/components/playground/RunSetup';

export function PlaygroundSettings({ store, canPickModels }: { store: string; canPickModels: boolean }) {
  const [value, setValue] = useState(() => readPlaygroundOptions(store));
  return <RunOptions value={value} canPickModels={canPickModels} onChange={(next) => {
    savePlaygroundOptions(store, next);
    setValue(next);
  }} />;
}
