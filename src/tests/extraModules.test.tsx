// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ModuleRoute } from '../components/ModuleRoute';
import { useAppNav } from '../hooks/useAppNav';

let active: string[] = [];
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ hasElevatedAccess: true, isAdmin: true, hasModule: (m: string) => active.includes(m) }),
}));

function Menu() {
  return <nav>{useAppNav().map((item) => <span key={item.to}>{item.label}</span>)}</nav>;
}
function show() {
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Menu />
      <Routes>
        <Route path="/inbox" element={<div>TELA_INBOX</div>} />
        <Route path="/dashboard" element={<ModuleRoute module="dashboard"><div>TELA_DASH</div></ModuleRoute>} />
      </Routes>
    </MemoryRouter>
  );
}
afterEach(cleanup);

describe('módulos adicionais', () => {
  it('somem do menu e da rota quando desligados', () => {
    active = [];
    show();
    expect(screen.getByText('TELA_INBOX')).toBeTruthy();
    for (const label of ['Dashboard', 'Agenda', 'Corretores', 'Leads', 'Disparo em lote']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    for (const label of ['Inbox', 'Empreendimentos', 'Acessos', 'CONFIGURAÇÕES']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });
  it('voltam quando ligados', () => {
    active = ['dashboard', 'disparo_lote'];
    show();
    expect(screen.getByText('TELA_DASH')).toBeTruthy();
    expect(screen.getByText('Disparo em lote')).toBeTruthy();
  });
});
