import { describe, expect, it } from 'vitest';
import { renderMap, permissionsForBot, type MapInput } from '../src/map';
const base = (): MapInput => ({
  guildId: '100',
  botId: '200',
  botRoleIds: [],
  roles: [{ id: '100', permissions: '68608' }],
  targetChannelId: '300',
  excludeIds: [],
  channels: [],
});
const channel = (id: string, name = 'general') => ({
  id,
  name,
  type: 0,
  position: 0,
  permission_overwrites: [],
});
describe('map privacy and rendering', () => {
  it('keeps media, category order, text before voice and snowflake ties', () => {
    const input = base();
    input.channels = [
      { ...channel('520'), type: 4, position: 1 },
      { ...channel('510'), type: 4 },
      { ...channel('601'), type: 2, parent_id: '510' },
      { ...channel('604'), type: 16, position: 3, parent_id: '510' },
      { ...channel('603'), type: 5, position: 3, parent_id: '510' },
      { ...channel('602'), parent_id: '520' },
      channel('605'),
    ];
    const text = renderMap(input).join('');
    expect([...text.matchAll(/\/100\/(\d+)\)/g)].map((m) => m[1])).toEqual([
      '605',
      '603',
      '604',
      '601',
      '602',
    ]);
    expect(text).toContain('🖼️');
  });
  it('excludes private channels and any explicit role deny', () => {
    const input = base();
    input.channels = [
      channel('401'),
      {
        ...channel('402', 'secret'),
        permission_overwrites: [
          { id: '100', type: 0, deny: '1024', allow: '0' },
        ],
      },
      {
        ...channel('403', 'role-hidden'),
        permission_overwrites: [
          { id: '999', type: 0, deny: '1024', allow: '0' },
        ],
      },
    ];
    const text = renderMap(input).join('');
    expect(text).toContain('/401)');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('role-hidden');
  });
  it('fails closed for missing role/overwrite data', () => {
    expect(() => renderMap({ ...base(), roles: [] })).toThrow();
    expect(
      renderMap({
        ...base(),
        channels: [{ id: '1', type: 0, name: 'hidden' }],
      }).join(''),
    ).not.toContain('hidden');
  });
  it('uses role aggregation then member permissions for bot', () => {
    const input = {
      ...base(),
      roles: [...base().roles, { id: '500', permissions: '0' }],
      botRoleIds: ['500'],
    };
    const c = {
      ...channel('401'),
      permission_overwrites: [
        { id: '100', type: 0, deny: '1024', allow: '0' },
        { id: '500', type: 0, deny: '0', allow: '1024' },
        { id: '200', type: 1, deny: '1024', allow: '0' },
      ],
    };
    expect(permissionsForBot(c, input) & 1024n).toBe(0n);
  });
  it('excludes entire categories and map target', () => {
    const input = base();
    input.excludeIds = ['500'];
    input.channels = [
      channel('300'),
      { ...channel('500'), type: 4 },
      { ...channel('501', 'child'), parent_id: '500' },
    ];
    expect(renderMap(input).join('')).not.toContain('/501)');
    expect(renderMap(input).join('')).not.toContain('/300)');
  });
  it('escapes names, splits at complete lines and is deterministic', () => {
    const input = base();
    input.channels = Array.from({ length: 90 }, (_, index) =>
      channel(String(1000 + index), '😀 [name] @everyone *x*'),
    );
    const pages = renderMap(input);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(1880);
      expect(page).not.toMatch(/@everyone/);
    }
    expect(pages.join('')).toContain('\\[name\\]');
    expect(renderMap(input)).toEqual(pages);
    expect(() => renderMap({ ...input, maxPages: 1 })).toThrow('page count');
  });
});
