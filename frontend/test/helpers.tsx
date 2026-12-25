import { knownRoles, spacesForRoles, type MeResponse, type Role } from '@simplearchitecture/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { StrictMode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { expect, vi } from 'vitest';
import { App } from '../src/App';

/** A made-up user with these roles, and the spaces the server says they open. */
export function userWith(...roles: Role[]): MeResponse {
  return {
    name: 'Alex Morgan',
    email: 'alex@example.com',
    roles: knownRoles(roles),
    spaces: spacesForRoles(roles),
    signIn: 'oidc',
  };
}

export const admin = userWith('Admin');
export const modeller = userWith('Modeller');
export const viewer = userWith('Viewer');
export const modellerAndViewer = userWith('Modeller', 'Viewer');
export const everyRole = userWith('Admin', 'Modeller', 'Viewer');
export const noRole = userWith();

/** One stubbed API route: answers matching requests. */
export type Handler = (request: {
  url: string;
  method: string;
  body: unknown;
  headers: Headers;
}) => Response | Promise<Response> | undefined;

export function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

export function apiError(status: number, message: string, extra: object = {}): Response {
  return Response.json({ statusCode: status, error: 'Error', message, ...extra }, { status });
}

/**
 * Stubs fetch. /api/me answers as `me` (a body, or a Response for errors); other requests go to
 * the handlers in order (first answer wins), then /api/sign-in-method answers `oidc`. The defined properties are none unless a handler
 * answers them. Anything else unhandled fails the request.
 */
export function stubApi(
  me: MeResponse | (() => Response | Promise<Response>),
  ...handlers: Handler[]
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/me') {
      return typeof me === 'function' ? me() : Response.json(me);
    }
    for (const handler of handlers) {
      const answer = await handler({
        url,
        method,
        body: init?.body,
        headers: new Headers(init?.headers),
      });
      if (answer) return answer;
    }
    // Signed out: the sign-in page asks which form to show. A provider, unless a handler says not.
    if (url === '/api/sign-in-method' && method === 'GET') {
      return Response.json({ method: 'oidc' });
    }
    if (url === '/api/properties' && method === 'GET') {
      return Response.json({ properties: [], elementProperties: [] });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * The requests made, leaving out those the app cancelled: under StrictMode (as in development)
 * React mounts effects twice, and the first mount's request is aborted.
 */
export function requests(fetchMock: ReturnType<typeof stubApi>): string[] {
  return fetchMock.mock.calls
    .filter(([, init]) => init?.signal?.aborted !== true)
    .map(([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${urlOf(input)}`);
}

/** Shows the router's current location, so tests can check navigation. */
function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location" hidden>
      {location.pathname + location.search}
    </output>
  );
}

export function currentLocation(): string {
  return document.querySelector('[data-testid="location"]')?.textContent ?? '';
}

/** Renders the app at a path, in StrictMode as main.tsx does, so dev-only effect bugs show. */
export function renderAt(path: string) {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <LocationProbe />
      </MemoryRouter>
    </StrictMode>,
  );
}

/**
 * Runs axe-core and fails on serious or critical issues. Colour contrast can't be computed in
 * jsdom (no layout or cascade of custom properties); contrast.test.ts checks the token contrast table.
 */
export async function expectNoSeriousAxeViolations(root: Element = document.body): Promise<void> {
  const results = await axe.run(root, {
    rules: { 'color-contrast': { enabled: false } },
    resultTypes: ['violations'],
  });
  const serious = results.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      help: violation.help,
      nodes: violation.nodes.map((node) => node.html.slice(0, 160)),
    }));
  expect(serious).toEqual([]);
}

/**
 * CPU time used by this process so far, in milliseconds. For a budget that matters to a person, such
 * as "a key press has no visible delay": waiting for a CPU doesn't count, so a busy machine doesn't
 * fail it, while real work does.
 */
export const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

/**
 * Makes `<dialog>` modal as in a browser, for one test: jsdom has neither `showModal` nor inertness.
 * While a dialog is open as modal, `focus()` on anything outside it does nothing, so a test catches
 * focus moved to the page before the dialog is gone. Returns the function that undoes it.
 */
export function modalDialogs(): () => void {
  const modal = new Set<HTMLDialogElement>();
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
    modal.add(this);
  };
  proto.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    modal.delete(this);
  };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with .call(this) below
  const focus = HTMLElement.prototype.focus;
  const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (
    this: HTMLElement,
  ) {
    const inert = [...modal].some((dialog) => dialog.isConnected && !dialog.contains(this));
    if (!inert) focus.call(this);
  });
  return () => {
    spy.mockRestore();
    delete (proto as Partial<typeof proto>).showModal;
    delete (proto as Partial<typeof proto>).close;
  };
}

/**
 * Opens the element's Relationships section in the details panel: it is closed when an element
 * opens. Nothing changes when it is open already.
 */
export async function expandRelationships(): Promise<void> {
  const panel = await screen.findByRole('complementary', { name: 'Details' });
  const toggle = await within(panel).findByRole('button', { name: /^Relationships\b/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
}
