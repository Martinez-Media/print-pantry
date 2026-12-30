import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ScadGenerator } from '@print-pantry/contracts';
import { GeneratorSettings } from './ScadCustomizer.js';

const tray: ScadGenerator = {
  id: 'tray', name: 'Tray', enabled: true, presets: [], exposed: ['width'],
  fields: [{ key: 'width', label: 'Width', defaultValue: 10, group: 'Parameters' }],
};
const lid: ScadGenerator = { ...tray, id: 'lid', name: 'Lid', enabled: false, exposed: [] };

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ enabled: true }));
  vi.stubGlobal('fetch', fetch);
  const saved = vi.fn(), reload = vi.fn();
  const editor = (revision: string, generators: ScadGenerator[], current = true, sourceRevision = 'v1') =>
    <GeneratorSettings path="/customizers" catalog={{ revision, generators, sourceRevision }}
      current={current} saved={saved} reload={reload} />;
  const view = render(editor('first', [tray, lid]));
  const rule = (name: string) => screen.getByText(new RegExp(`^${name} ·`)).closest('details')!;
  fireEvent.click(screen.getByText('Tray · Enabled'));
  fireEvent.click(screen.getByText('Lid · Off'));
  return { editor, rule, fetch, saved, reload, rerender: view.rerender };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps sibling fields, hints, preset drafts and disclosures through a save, refresh and reorder', async () => {
  const { editor, rule, fetch, saved, rerender } = setup();
  const a = within(rule('Tray'));
  const b = within(rule('Lid'));
  fireEvent.click(b.getByLabelText('Allow customization'));
  fireEvent.change(b.getByLabelText('Design name'), { target: { value: 'Sliding lid' } });
  fireEvent.click(b.getByLabelText(/Width/));
  fireEvent.click(b.getByText('Units and help for requesters'));
  fireEvent.change(b.getByLabelText('Unit for Width'), { target: { value: 'mm' } });
  fireEvent.change(b.getByLabelText('Hint for Width'), { target: { value: 'Measure inside' } });
  fireEvent.click(b.getByText('Add a preset'));
  fireEvent.change(b.getByLabelText('Preset name'), { target: { value: 'Small' } });
  fireEvent.click(b.getByText('Add to presets'));
  fireEvent.change(b.getByLabelText('Preset name'), { target: { value: 'Large' } });
  fireEvent.change(b.getByRole('spinbutton'), { target: { value: '20' } });
  fireEvent.click(b.getByLabelText('Recommend this preset'));
  fireEvent.change(a.getByLabelText('Design name'), { target: { value: 'New tray ' } });
  fireEvent.click(a.getByText('Save customization'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  rerender(editor('first', [tray, lid], false));
  expect(b.getByText('Save customization').matches(':disabled')).toBe(true);
  rerender(editor('second', [structuredClone(lid), { ...tray, name: 'New tray' }]));
  expect(rule('New tray').open).toBe(true);
  expect(a.getByDisplayValue('New tray')).toBeTruthy();
  expect(rule('Lid').open).toBe(true);
  expect(b.getByLabelText('Hint for Width').closest('details')!.open).toBe(true);
  expect(b.getByLabelText('Preset name').closest('details')!.open).toBe(true);
  fireEvent.click(b.getByText('Save customization'));
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
    revision: 'second', id: 'lid', name: 'Sliding lid', enabled: true, exposed: ['width'],
    guidance: [{ key: 'width', unit: 'mm', hint: 'Measure inside' }],
    presets: [{ name: 'Small', recommended: false, values: { width: 10 } }, { name: 'Large', recommended: true, values: { width: 20 } }],
  });
});

it('keeps a rejected draft but prevents retry against changed settings until explicit discard', async () => {
  const { editor, rule, fetch, saved, reload, rerender } = setup();
  fetch.mockResolvedValueOnce(Response.json({ error: 'Stale' }, { status: 409 }));
  const a = within(rule('Tray'));
  fireEvent.change(a.getByLabelText('Design name'), { target: { value: 'My tray' } });
  fireEvent.click(a.getByText('Save customization'));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(saved).not.toHaveBeenCalled();
  expect(a.getByText('Save customization').matches(':disabled')).toBe(true);
  rerender(editor('second', [{ ...tray, name: 'Other tray' }, lid]));
  expect(a.getByRole('alert').textContent).toContain('changed while you were editing');
  expect(a.getByDisplayValue('My tray')).toBeTruthy();
  fireEvent.submit(a.getByText('Save customization').closest('form')!);
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.click(a.getByText('Discard draft and load latest'));
  expect(a.getByDisplayValue('Other tray')).toBeTruthy();
  expect(a.queryByRole('alert')).toBeNull();
});

it('retains a readable draft when its input is replaced or removed, without permitting a stale save', () => {
  const { editor, rule, rerender } = setup();
  const a = within(rule('Tray'));
  fireEvent.change(a.getByLabelText('Design name'), { target: { value: 'My tray' } });
  rerender(editor('second', [tray, lid], true, 'v2'));
  expect(a.getByText('Save customization').matches(':disabled')).toBe(true);
  expect(a.getByRole('alert').textContent).toContain('source files changed');
  rerender(editor('third', [lid]));
  expect(a.getByRole('alert').textContent).toContain('no longer available');
  expect(a.getByDisplayValue('My tray')).toBeTruthy();
  fireEvent.click(a.getByText('Discard draft'));
  expect(screen.queryByDisplayValue('My tray')).toBeNull();
});
