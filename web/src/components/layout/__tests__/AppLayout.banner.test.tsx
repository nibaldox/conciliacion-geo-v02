import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AppLayout } from '../AppLayout';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../Header', () => ({ Header: () => <header /> }));
vi.mock('../LeftSidebar', () => ({ LeftSidebar: () => <aside /> }));
vi.mock('../ViewsToolbar', () => ({ ViewsToolbar: () => <nav data-slot="views-toolbar" /> }));
vi.mock('../../demo/DemoBanner', () => ({ DemoBanner: () => null }));
const workflow = vi.hoisted(() => ({ isComplete: false }));
vi.mock('../../../hooks/useWorkflowStatus', () => ({ useWorkflowStatus: () => workflow }));
vi.mock('../../ai-chat/AgentWorkspaceShell', () => ({ AgentWorkspaceShell: ({ children, canvasHeader, dataEntry }: { children: React.ReactNode; canvasHeader: React.ReactNode; dataEntry?: boolean }) => <div data-testid="shell" data-data-entry={String(dataEntry)}>{canvasHeader}{children}</div> }));

const banner = <div role="alert">aviso</div>;

describe('AppLayout banner', () => {
  it('renders the banner under the header, outside main, in assistant mode', () => {
    const { container } = render(<AppLayout assistant banner={banner}>contenido</AppLayout>);
    const slot = container.querySelector('[data-slot="app-banner"]');
    const header = container.querySelector('header');
    expect(slot).not.toBeNull();
    expect(slot).toContainElement(screen.getByRole('alert'));
    expect(header).not.toBeNull();
    expect(header!.parentElement).toBe(slot!.parentElement);
    expect(header!.compareDocumentPosition(slot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot!.closest('main')).toBeNull();
  });

  it('renders the banner under the header, outside main, without assistant', () => {
    const { container } = render(<AppLayout banner={banner}>contenido</AppLayout>);
    const slot = container.querySelector('[data-slot="app-banner"]');
    const header = container.querySelector('header');
    expect(slot).not.toBeNull();
    expect(slot).toContainElement(screen.getByRole('alert'));
    expect(header!.parentElement).toBe(slot!.parentElement);
    expect(header!.compareDocumentPosition(slot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot!.closest('main')).toBeNull();
  });

  it('renders no banner slot when no banner is given (assistant mode)', () => {
    const { container } = render(<AppLayout assistant>contenido</AppLayout>);
    expect(container.querySelector('[data-slot="app-banner"]')).toBeNull();
  });

  it('renders no banner slot when no banner is given (without assistant)', () => {
    const { container } = render(<AppLayout>contenido</AppLayout>);
    expect(container.querySelector('[data-slot="app-banner"]')).toBeNull();
  });

  it('pads the banner on both block sides', () => {
    const { container } = render(<AppLayout banner={banner}>contenido</AppLayout>);
    const slot = container.querySelector('[data-slot="app-banner"]');
    expect(slot).not.toBeNull();
    expect(slot!.classList.contains('py-2')).toBe(true);
    expect(slot!.classList.contains('pt-2')).toBe(false);
  });
});
