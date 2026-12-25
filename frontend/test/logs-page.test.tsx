import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LogEntry, LogsResponse } from '@simplearchitecture/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { logRangeOffsets } from '../src/admin/log-days';
import {
  admin,
  apiError,
  expectNoSeriousAxeViolations,
  modeller,
  renderAt,
  requests,
  stubApi,
  viewer,
  type Handler,
} from './helpers';

/** Admin → Logs: what the server recorded, for a range of days, newest first. */

const pad = (value: number) => String(value).padStart(2, '0');
const localDay = (date: Date) =>
  `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const today = () => localDay(new Date());
/** The browser's offset at local midnight starting `day`, `after` days on. */
const offsetAt = (day: string, after = 0) => {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date + after).getTimezoneOffset();
};
const offsets = (from: string, to: string) =>
  `tzOffset=${String(offsetAt(from))}&toTzOffset=${String(offsetAt(to, 1))}`;

/**
 * Runs the test in the time zone `zone` (Node applies a change of TZ at once); put back after it.
 * Central Europe: summer time starts at 02:00 on 2026-03-29 and ends at 03:00 on 2026-10-25.
 */
const startingTimeZone = process.env.TZ;
function useTimeZone(zone: string) {
  process.env.TZ = zone;
}

afterEach(() => {
  if (startingTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = startingTimeZone;
});

const entries: LogEntry[] = [
  {
    id: '3',
    time: '2026-03-10T11:00:05.000Z',
    level: 'error',
    msg: 'request failed',
    extra: { reqId: 'req-9', err: { type: 'Error', message: 'made-up failure' } },
  },
  {
    id: '2',
    time: '2026-03-10T10:30:00.000Z',
    level: 'warn',
    msg: 'cross-origin request refused',
    extra: { origin: 'https://other.example.test' },
  },
  { id: '1', time: '2026-03-10T09:00:00.000Z', level: 'info', msg: 'server listening', extra: {} },
];

const logsUrl = /^\/api\/admin\/logs\?/;

/** Answers GET /api/admin/logs with `answer(params)`. */
function logsApi(answer: (params: URLSearchParams) => Response | Promise<Response>): Handler {
  return ({ url, method }) => {
    if (method === 'GET' && logsUrl.test(url)) return answer(new URL(url, 'http://x').searchParams);
    return undefined;
  };
}

const ok = (body: LogsResponse) => () => Response.json(body);

const logRequests = (fetchMock: ReturnType<typeof stubApi>) =>
  requests(fetchMock).filter((request) => request.startsWith('GET /api/admin/logs'));

const panel = () => screen.getByRole('region', { name: 'Log entries' });
const lines = () => Array.from(panel().querySelectorAll<HTMLElement>(':scope > .log-line'));

/** What the page's own live region says. */
const status = () => document.querySelector('.page > .vh[role="status"]')?.textContent;
/** The text an input is described by. */
const describedBy = (input: HTMLElement) =>
  document.getElementById(input.getAttribute('aria-describedby') ?? '')?.textContent;

async function openPage(
  answer: (params: URLSearchParams) => Response | Promise<Response>,
  me = admin,
) {
  const fetchMock = stubApi(me, logsApi(answer));
  renderAt('/admin/logs');
  await screen.findByRole('heading', { name: 'Logs', level: 1 });
  return fetchMock;
}

describe('Admin → Logs', () => {
  it('is the last Admin page, for Admins only', async () => {
    await openPage(ok({ entries: [], truncated: false }));
    const nav = screen.getByRole('navigation', { name: 'Admin pages' });
    const links = within(nav).getAllByRole('link');
    expect(links.at(-1)?.textContent).toBe('Logs');
    expect(links.at(-1)?.getAttribute('aria-current')).toBe('page');
    expect(document.title).toBe('Logs – Admin – SimpleArchitecture');

    for (const who of [modeller, viewer]) {
      document.body.innerHTML = '';
      const fetchMock = stubApi(who, logsApi(ok({ entries, truncated: false })));
      renderAt('/admin/logs');
      await screen.findByRole('heading', { level: 1, name: "You don't have access to Admin" });
      expect(logRequests(fetchMock)).toEqual([]);
    }
  });

  it('loads today in the browser’s time zone at first, and shows the entries', async () => {
    const fetchMock = await openPage(ok({ entries, truncated: false }));
    await screen.findByRole('region', { name: 'Log entries' });

    expect(screen.getByLabelText<HTMLInputElement>('From').value).toBe(today());
    expect(screen.getByLabelText<HTMLInputElement>('To').value).toBe(today());
    expect(screen.getByLabelText<HTMLSelectElement>('Level').value).toBe('');
    expect(logRequests(fetchMock)).toEqual([
      `GET /api/admin/logs?from=${today()}&to=${today()}&${offsets(today(), today())}`,
    ]);

    const region = panel();
    expect(region.tagName).toBe('PRE');
    expect(region.className).toBe('logs-text');
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: /Details/ })).toBeNull();

    // One line per entry, in the order received (newest first).
    const shown = lines();
    expect(shown).toHaveLength(3);
    expect(region.children).toHaveLength(3);
    const time = shown[0]?.querySelector('time');
    expect(time?.getAttribute('datetime')).toBe('2026-03-10T11:00:05.000Z');
    expect(time?.textContent).toMatch(/^\d{2}:\d{2}:05$/);
    const at = (index: number) => shown[index]?.querySelector('time')?.textContent ?? '';
    expect(shown[0]?.textContent).toBe(
      `${at(0)}  error  request failed  {"reqId":"req-9","err":{"type":"Error","message":"made-up failure"}}`,
    );
    expect(shown[1]?.textContent).toBe(
      `${at(1)}  warn   cross-origin request refused  {"origin":"https://other.example.test"}`,
    );
    // No other fields: nothing after the message, not even spaces.
    expect(shown[2]?.textContent).toBe(`${at(2)}  info   server listening`);

    await waitFor(() => {
      expect(screen.getByText('3 log entries.')).toBeTruthy();
    });
    expect(region.getAttribute('aria-busy')).toBe('false');
    // Nothing moves focus on load; the panel is one Tab stop.
    expect(document.activeElement).not.toBe(region);
    region.focus();
    expect(document.activeElement).toBe(region);
    await expectNoSeriousAxeViolations();
  });

  it('shows every message in full, and a dash for an empty one', async () => {
    const long = `cross-origin request refused ${'from a made-up origin '.repeat(20)}end`;
    expect(long.length).toBeGreaterThan(400);
    await openPage(
      ok({
        entries: [
          { id: '7', time: '2026-03-10T08:00:00.000Z', level: 'warn', msg: long, extra: {} },
          { id: '6', time: '2026-03-10T07:00:00.000Z', level: 'debug', msg: '', extra: {} },
          ...entries,
        ],
        truncated: false,
      }),
    );
    await screen.findByRole('region', { name: 'Log entries' });
    const [first, second] = lines();
    const time = (line: HTMLElement | undefined) => line?.querySelector('time')?.textContent ?? '';
    expect(first?.textContent).toBe(`${time(first)}  warn   ${long}`);
    expect(second?.textContent).toBe(`${time(second)}  debug  —`);
  });

  it('asks again for the dates and level chosen, with dates in times over several days', async () => {
    const fetchMock = await openPage((params) =>
      Response.json({
        entries: params.get('level') === 'warn' ? entries.slice(0, 2) : entries,
        truncated: false,
      }),
    );
    await screen.findByRole('region', { name: 'Log entries' });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-03-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-03-10' } });
    fireEvent.change(screen.getByLabelText('Level'), { target: { value: 'warn' } });
    // Nothing is asked for until Show logs.
    expect(logRequests(fetchMock)).toHaveLength(1);
    const button = screen.getByRole('button', { name: 'Show logs' });
    button.focus();
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText('2 log entries.')).toBeTruthy();
    });
    expect(logRequests(fetchMock).at(-1)).toBe(
      `GET /api/admin/logs?from=2026-03-01&to=2026-03-10&level=warn&${offsets('2026-03-01', '2026-03-10')}`,
    );
    expect(panel().querySelector('time')?.textContent).toMatch(/^2026-03-\d{2} \d{2}:\d{2}:05$/);
    // Focus stays where it was.
    expect(document.activeElement).toBe(button);
  });

  it('asks for each end of the range at its own offset when a clock change falls between', async () => {
    useTimeZone('Europe/Berlin');
    const fetchMock = await openPage(ok({ entries, truncated: false }));
    await screen.findByRole('region', { name: 'Log entries' });

    // Summer time ends during 2026-10-25: the range starts two hours ahead and ends one ahead.
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-20' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-10-27' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show logs' }));
    await waitFor(() => {
      expect(logRequests(fetchMock)).toHaveLength(2);
    });
    expect(logRequests(fetchMock).at(-1)).toBe(
      'GET /api/admin/logs?from=2026-10-20&to=2026-10-27&tzOffset=-120&toTzOffset=-60',
    );
  });

  it.each([
    ['From empty', { from: '' }, 'From', 'Choose a From date.', 'From'],
    ['To empty', { to: '' }, 'To', 'Choose a To date.', 'To'],
    ['both empty', { from: '', to: '' }, 'From', 'Choose a From date.', 'From'],
    [
      'To before From',
      { from: '2026-03-10', to: '2026-03-09' },
      'To',
      "To can't be before From.",
      'From',
    ],
    [
      'more than 31 days',
      { from: '2026-01-01', to: '2026-03-10' },
      'To',
      'Choose 31 days or fewer.',
      'To',
    ],
  ])('says what is wrong with %s, and asks for nothing', async (...row) => {
    const [, values, field, message, focused] = row;
    const fetchMock = await openPage(ok({ entries, truncated: false }));
    await screen.findByText('3 log entries.');
    for (const [name, value] of Object.entries(values)) {
      fireEvent.change(screen.getByLabelText(name === 'from' ? 'From' : 'To'), {
        target: { value },
      });
    }
    fireEvent.submit(screen.getByRole('form', { name: 'Log dates and level' }));

    const input = screen.getByLabelText(field);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const error = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(error?.textContent).toBe(message);
    expect(error?.className).toBe('field-error');
    expect(document.activeElement).toBe(screen.getByLabelText(focused));
    // Focus reads the error: the status says nothing, not even the last count.
    expect(status()).toBe('');
    expect(logRequests(fetchMock)).toHaveLength(1);
  });

  it('marks both dates when To is before From, and focuses From again each time', async () => {
    const fetchMock = await openPage(ok({ entries, truncated: false }));
    await screen.findByText('3 log entries.');
    const from = screen.getByLabelText('From');
    const to = screen.getByLabelText('To');
    fireEvent.change(from, { target: { value: '2026-03-10' } });
    fireEvent.change(to, { target: { value: '2026-03-09' } });
    const button = screen.getByRole('button', { name: 'Show logs' });

    for (let time = 0; time < 2; time += 1) {
      button.focus();
      fireEvent.click(button);
      expect(document.activeElement).toBe(from);
      for (const input of [from, to]) {
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(describedBy(input)).toBe("To can't be before From.");
      }
      // Shown once, under To.
      expect(screen.getAllByText("To can't be before From.")).toHaveLength(1);
      expect(status()).toBe('');
    }
    expect(logRequests(fetchMock)).toHaveLength(1);

    fireEvent.change(to, { target: { value: '2026-03-10' } });
    button.focus();
    fireEvent.click(button);
    await screen.findByText('3 log entries.');
    for (const input of [from, to]) {
      expect(input.getAttribute('aria-invalid')).toBe('false');
      expect(input.getAttribute('aria-describedby')).toBeNull();
    }
    expect(logRequests(fetchMock)).toHaveLength(2);
    expect(document.activeElement).toBe(button);
  });

  it('announces the error when focus is already in the date to correct', async () => {
    const fetchMock = await openPage(ok({ entries, truncated: false }));
    await screen.findByText('3 log entries.');
    const from = screen.getByLabelText('From');
    fireEvent.change(from, { target: { value: '' } });
    from.focus();
    fireEvent.submit(screen.getByRole('form', { name: 'Log dates and level' }));
    expect(document.activeElement).toBe(from);
    expect(status()).toBe('Choose a From date.');
    expect(logRequests(fetchMock)).toHaveLength(1);

    // From elsewhere, focus reads it: the status is cleared so it isn't read twice.
    const button = screen.getByRole('button', { name: 'Show logs' });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(from);
    expect(status()).toBe('');
  });

  it('says when there are no entries', async () => {
    await openPage(ok({ entries: [], truncated: false }));
    const empty = await screen.findByText('No log entries for these dates.', {
      selector: '.table-card.empty p',
    });
    expect(empty).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Log entries' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says when only the newest 1,000 are shown', async () => {
    await openPage(ok({ entries, truncated: true }));
    const region = await screen.findByRole('region', { name: 'Log entries' });
    const notice = screen.getByText(
      'Showing the newest 1,000 entries. Narrow the dates or level to see the rest.',
    );
    expect(notice.className).toBe('muted logs-capped');
    // Directly above the panel.
    expect(notice.nextElementSibling).toBe(region);
  });

  it('says when the logs could not be loaded, and tries again', async () => {
    let fail = true;
    const fetchMock = await openPage(() =>
      fail
        ? apiError(503, 'The database is not reachable.')
        : Response.json({ entries, truncated: false }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert.className).toContain('load-error');
    expect(alert.textContent).toContain("The logs couldn't be loaded.");
    expect(alert.textContent).toContain('The database is not reachable.');

    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await screen.findByRole('region', { name: 'Log entries' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(logRequests(fetchMock)).toHaveLength(2);
  });

  it('shows Loading while it waits', async () => {
    let release: (response: Response) => void = () => undefined;
    stubApi(
      admin,
      logsApi(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      ),
    );
    renderAt('/admin/logs');
    expect((await screen.findByText('Loading…')).getAttribute('role')).toBe('status');
    release(Response.json({ entries, truncated: false }));
    await screen.findByRole('region', { name: 'Log entries' });
    expect(screen.queryByText('Loading…')).toBeNull();
  });
});

describe('the log panel styles', () => {
  const css = readFileSync(join(import.meta.dirname, '../src/styles/models.css'), 'utf8');
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
  };

  it('wrap the lines with a hanging indent, never sideways, and scroll the panel down', () => {
    const text = rule('.logs-text');
    expect(text).toContain('white-space: pre-wrap;');
    expect(text).toContain('overflow-wrap: anywhere;');
    expect(text).toContain('overflow-y: auto;');
    expect(text).toContain('max-height: 70vh;');
    expect(text).toContain('font: 12px/1.5 var(--mono);');
    expect(text).toContain('background: var(--surface-2);');
    expect(rule('.logs-text:focus-visible')).toContain('outline: 2px solid var(--focus);');
    const line = rule('.log-line');
    expect(line).toContain('display: block;');
    expect(line).toContain('padding-left: 2ch;');
    expect(line).toContain('text-indent: -2ch;');
    // The table and its Details are gone.
    expect(css).not.toMatch(/\.logs-table|\.log-fields|\.log-details/);
  });
});

describe('logRangeOffsets', () => {
  it('gives the offsets at local midnight starting From and after To', () => {
    useTimeZone('Europe/Berlin');
    // Into summer time (it starts during 2026-03-29) and out of it (it ends during 2026-10-25).
    expect(logRangeOffsets('2026-03-20', '2026-03-29')).toEqual({
      tzOffset: -60,
      toTzOffset: -120,
    });
    expect(logRangeOffsets('2026-10-20', '2026-10-25')).toEqual({
      tzOffset: -120,
      toTzOffset: -60,
    });
    // A single day with no change in it, and one with the change.
    expect(logRangeOffsets('2026-07-01', '2026-07-01')).toEqual({
      tzOffset: -120,
      toTzOffset: -120,
    });
    expect(logRangeOffsets('2026-10-25', '2026-10-25')).toEqual({
      tzOffset: -120,
      toTzOffset: -60,
    });
  });

  it('gives the offset as each day starts where the clocks spring forward at midnight', () => {
    // Santiago: 2026-09-06 starts at 01:00, three hours behind UTC; before it, four.
    useTimeZone('America/Santiago');
    expect(logRangeOffsets('2026-09-05', '2026-09-05')).toEqual({
      tzOffset: 240,
      toTzOffset: 240,
    });
    expect(logRangeOffsets('2026-09-06', '2026-09-06')).toEqual({
      tzOffset: 240,
      toTzOffset: 180,
    });
    // Havana: 2026-03-08 starts at 01:00, four hours behind UTC; before it, five.
    useTimeZone('America/Havana');
    expect(logRangeOffsets('2026-03-07', '2026-03-07')).toEqual({
      tzOffset: 300,
      toTzOffset: 300,
    });
    expect(logRangeOffsets('2026-03-08', '2026-03-08')).toEqual({
      tzOffset: 300,
      toTzOffset: 240,
    });
  });
});
