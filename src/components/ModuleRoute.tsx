import type { ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';

/** Tela de módulo adicional fora do ar volta para o Inbox. */
export function ModuleRoute({ module, children }: { module?: string; children: ReactNode }) {
  const { hasModule } = useAuth();
  if (module && !hasModule(module)) return <Navigate to="/inbox" replace />;
  return <>{children}</>;
}
