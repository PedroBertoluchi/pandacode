import { ErrorBoundary, type ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { recoverRender } from '../store/render-recovery.ts';

export function RouteRecovery(props: ErrorBoundaryProps) {
  const { retry } = props;
  useEffect(() => recoverRender(retry, performance.now()), [retry]);
  return <ErrorBoundary {...props} />;
}
