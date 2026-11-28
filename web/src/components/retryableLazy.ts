import { type ComponentProps, type ComponentType, createElement, lazy } from 'react';

interface Entry {
  failed: boolean;
  reset: () => void;
}

// Every retryableLazy() entry, so resetFailedLazyImports() can find the failed ones.
const entries = new Set<Entry>();

// Recreates the React.lazy of each failed entry so its importer runs again on the
// next render. Entries that loaded fine are not touched. Returns how many were reset.
// Only call this from an explicit user action (ErrorBoundary's "Reintentar").
export function resetFailedLazyImports(): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.failed) {
      entry.reset();
      count += 1;
    }
  }
  return count;
}

// React.lazy keeps a rejected import for the life of the component, so a retry needs a
// new React.lazy. The render never creates one: only resetFailedLazyImports() does.
export function retryableLazy<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
): ComponentType<ComponentProps<T>> {
  const entry: Entry = { failed: false, reset: () => {} };
  const tracked = () =>
    importer().catch((error: unknown) => {
      entry.failed = true;
      throw error;
    });
  let Current = lazy(tracked);
  entry.reset = () => {
    entry.failed = false;
    Current = lazy(tracked);
  };
  entries.add(entry);
  return function RetryableLazy(props: ComponentProps<T>) {
    return createElement(Current, props);
  };
}
