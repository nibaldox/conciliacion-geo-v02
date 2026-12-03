import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/Button';
import { resetFailedLazyImports } from './retryableLazy';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
}

function DefaultErrorFallback({ error, onRetry }: { error?: Error; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center justify-center p-8 text-center">
      <div aria-hidden="true" className="text-4xl mb-4">⚠️</div>
      <h3 className="text-lg font-bold text-text-primary mb-2">{t('errorBoundary.title')}</h3>
      <p className="text-sm text-text-secondary mb-2">{t('errorBoundary.hint')}</p>
      {error?.message && <p className="text-xs text-text-muted mb-4">{error.message}</p>}
      <Button variant="primary" size="sm" onClick={onRetry}>
        {t('errorBoundary.retry')}
      </Button>
    </div>
  );
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback;
      return (
        <DefaultErrorFallback
          error={this.state.error}
          onRetry={() => {
            resetFailedLazyImports();
            this.setState({ hasError: false });
          }}
        />
      );
    }
    return this.props.children;
  }
}
