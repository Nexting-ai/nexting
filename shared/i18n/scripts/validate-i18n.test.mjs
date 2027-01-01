import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG_GROUPS, loadCatalogs, validateCatalogs } from './validate-i18n.mjs';

const config = { supportedLocales: ['en', 'de'], defaultLocale: 'en', endonyms: { en: 'English', de: 'Deutsch' },
  fallbackChains: {}, glossary: ['Nexting'] };
const check = de => validateCatalogs(config, { en: { 'a.json': { hello: 'Hello {name} from Nexting' } }, de: { 'a.json': de } });

test('every catalog in this checkout is complete', () => {
  assert.ok(CATALOG_GROUPS.length > 0);
  for (const group of CATALOG_GROUPS) assert.ok(Object.keys(loadCatalogs(group).catalogs).length > 1, group);
});

test('a translation needs the same keys, placeholders and product names', () => {
  assert.deepEqual(check({ hello: 'Hallo {name} von Nexting' }), []);
  assert.match(check({ other: 'x' }).join('\n'), /is missing hello/);
  assert.match(check({ hello: 'Hallo von Nexting' }).join('\n'), /different placeholders/);
  assert.match(check({ hello: 'Hallo {name}' }).join('\n'), /must preserve "Nexting"/);
});
