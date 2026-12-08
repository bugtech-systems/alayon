import { DEFAULT_RUN, type RunConfig } from '@/components/playground/RunSetup';

export function readPlaygroundOptions(store: string) {
  try {
    const value = JSON.parse(localStorage.getItem(`playground-options:${store}`) ?? '{}');
    return { ...DEFAULT_RUN, ...value, customer: null } as RunConfig;
  } catch {
    return DEFAULT_RUN;
  }
}

export function savePlaygroundOptions(store: string, options: RunConfig) {
  const { mode, skipTools, temperature, classifyModel, composeModel } = options;
  localStorage.setItem(`playground-options:${store}`, JSON.stringify({ mode, skipTools, temperature, classifyModel, composeModel }));
}
