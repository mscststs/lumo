import { describe, expect, it } from 'vitest';
import { groupArticles } from '@/entrypoints/options/docs/groups';
import type { DocPage } from '@/entrypoints/options/docs/types';

/**
 * The contents page's grouping rule, tested away from the DOM.
 *
 * The rule is small but it decides the shape of the page, and the two cases that
 * do not occur in the shipped bundles today — a guide whose overview is not
 * listed first, and a `group` pointing at an article this bundle does not ship —
 * are exactly the ones a future content edit can introduce.
 */

const article = (id: string, group?: string): DocPage =>
  ({ id, title: id, summary: `${id} summary`, group, sections: [] }) as DocPage;

describe('grouping the manual contents', () => {
  it('puts a guide under its overview, in bundle order', () => {
    const groups = groupArticles([
      article('guide'),
      article('guide-part-2', 'guide'),
      article('solo'),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]?.head?.id).toBe('guide');
    expect(groups[0]?.entries.map((entry) => entry.id)).toEqual(['guide-part-2']);
    expect(groups[1]).toEqual({ head: null, entries: [article('solo')] });
  });

  it('leads with the overview even when the bundle lists a part first', () => {
    const groups = groupArticles([article('guide-part-2', 'guide'), article('guide')]);

    expect(groups[0]?.head?.id).toBe('guide');
    expect(groups[0]?.entries.map((entry) => entry.id)).toEqual(['guide-part-2']);
  });

  it('renders a single article on its own, with no heading to duplicate it', () => {
    const groups = groupArticles([article('solo')]);

    expect(groups).toEqual([{ head: null, entries: [article('solo')] }]);
  });

  it('keeps an article standalone when its group names something unshipped', () => {
    const groups = groupArticles([article('orphan', 'missing'), article('solo')]);

    expect(groups.map((group) => group.head)).toEqual([null, null]);
    expect(groups[0]?.entries.map((entry) => entry.id)).toEqual(['orphan']);
  });

  it('starts a guide where its first part appears, with the overview leading it', () => {
    const groups = groupArticles([
      article('guide-part-2', 'guide'),
      article('solo'),
      article('guide'),
    ]);

    expect(groups.map((group) => group.head?.id ?? group.entries[0]?.id)).toEqual([
      'guide',
      'solo',
    ]);
    expect(groups[0]?.entries.map((entry) => entry.id)).toEqual(['guide-part-2']);
  });
});
