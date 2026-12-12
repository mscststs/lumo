import { describe, expect, it } from 'vitest';
import { groupBySections } from '@/entrypoints/options/docs/groups';
import type { DocPage, DocsSectionRef } from '@/entrypoints/options/docs/types';

/**
 * The contents page's grouping rule, tested away from the DOM.
 *
 * `scripts/i18n/docs-check.mjs` rejects a bundle whose sections and article list
 * disagree, so the cases below are the ones only the runtime can meet: a bundle
 * written before sections existed, and a stale id that the build gate never saw.
 */

const article = (id: string, landing?: true): DocPage =>
  ({ id, title: id, summary: `${id} summary`, landing, sections: [] }) as DocPage;

const section = (id: string, docIds: string[]): DocsSectionRef =>
  ({ id, title: id, docIds }) as DocsSectionRef;

describe('grouping the manual contents', () => {
  it('lists articles under their section, in the declared order', () => {
    const groups = groupBySections(
      [article('overview', true), article('b'), article('a'), article('c')],
      [section('two', ['a']), section('one', ['b', 'c'])],
    );

    expect(groups.map((group) => group.title)).toEqual(['two', 'one']);
    expect(groups[1]?.entries.map((entry) => entry.id)).toEqual(['b', 'c']);
  });

  it('keeps the landing article out of the list and never heads an empty section', () => {
    const groups = groupBySections(
      [article('overview', true), article('a')],
      [section('empty', []), section('real', ['a', 'missing'])],
    );

    expect(groups.map((group) => group.entries.map((entry) => entry.id))).toEqual([['a']]);
  });

  it('falls back to one untitled group for an edition written before sections', () => {
    const groups = groupBySections([article('a'), article('b')], undefined);

    expect(groups).toEqual([{ title: null, entries: [article('a'), article('b')] }]);
  });
});
