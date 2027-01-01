import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const I18N_ROOT = fileURLToPath(new URL("../", import.meta.url));
// A checkout may carry only some of the catalogs.
export const CATALOG_GROUPS = ["desktop", "agent-usage", "remote-terminal", "web"]
  .filter(group => existsSync(resolve(I18N_ROOT, group)));
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const LEGACY_FORMAT = /%(?:(?:\d+\$)?(?:@|l{0,2}[diu])|%)/;
const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalLocale(value) {
  try {
    return typeof value === "string" && Intl.getCanonicalLocales(value)[0] === value;
  } catch {
    return false;
  }
}

export function validateConfig(config) {
  if (!isObject(config) || !Array.isArray(config.supportedLocales)) return ["Expected a supportedLocales array"];
  const errors = [];
  const supported = new Set(config.supportedLocales);
  if (supported.size !== config.supportedLocales.length || ![...supported].every(isCanonicalLocale)) {
    errors.push("supportedLocales must contain unique canonical BCP-47 tags");
  }
  if (config.defaultLocale !== "en" || !supported.has("en")) errors.push("The base locale must be en");
  if (!isObject(config.endonyms) || Object.keys(config.endonyms).length !== supported.size
    || ![...supported].every(locale => Object.hasOwn(config.endonyms, locale)
      && typeof config.endonyms[locale] === "string" && config.endonyms[locale].trim())) {
    errors.push("endonyms must name each supported locale once");
  }
  if (!isObject(config.fallbackChains)) errors.push("Expected a fallbackChains object");
  else {
    for (const [tag, chain] of Object.entries(config.fallbackChains)) {
      if (!isCanonicalLocale(tag) || !Array.isArray(chain) || chain.at(-1) !== config.defaultLocale
        || new Set(chain).size !== chain.length || !chain.every(locale => supported.has(locale) && locale !== tag)) {
        errors.push(`Invalid fallback chain for ${tag}`);
      }
    }
  }
  if (!Array.isArray(config.glossary) || config.glossary.length === 0
    || !config.glossary.every(term => typeof term === "string" && /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(term))
    || new Set(config.glossary.map(term => term.toLowerCase())).size !== config.glossary.length) {
    errors.push("glossary must contain unique, nonempty brand names");
  }
  return errors;
}

function checkParity(expected, actual, where, errors) {
  for (const key of Object.keys(expected)) {
    if (!Object.hasOwn(actual, key)) errors.push(`${where} is missing ${key}`);
  }
  for (const key of Object.keys(actual)) {
    if (!Object.hasOwn(expected, key)) errors.push(`${where} has unexpected ${key}`);
  }
}

function placeholders(value) {
  return [...new Set(Array.from(value.matchAll(PLACEHOLDER), ([, name]) => name))].sort();
}

// Qualified keys retain their ID when their copy moves between domain files.
export function desktopMessageKey(file, key) {
  return key.includes(".") ? key : `${file.slice(0, -".json".length)}.${key}`;
}

export function validateCatalogs(config, catalogs, group = "desktop") {
  const errors = validateConfig(config);
  if (errors.length) return errors;
  if (!isObject(catalogs) || !isObject(catalogs[config.defaultLocale])) return ["Expected the en catalog"];

  const base = catalogs[config.defaultLocale];
  if (Object.keys(base).length === 0) errors.push("The en catalog has no files");
  // Only unambiguous brands are enforced. Context-dependent glossaryAdvisory
  // entries, such as Next, are reviewed by translators.
  const brandPatterns = config.glossary.map(term => [term, new RegExp(`(?<![A-Za-z0-9_])${term}(?![A-Za-z0-9_])`)]);
  checkParity(config.endonyms, catalogs, group, errors);
  for (const [locale, files] of Object.entries(catalogs)) {
    if (!isObject(files)) {
      errors.push(`${locale} must have a catalog directory`);
      continue;
    }
    checkParity(base, files, locale, errors);
    // Russian needs distinct forms beyond the English keys. Other catalogs may
    // use _other for additional CLDR categories, such as Spanish millions.
    const requiredPluralCategories = locale === "ru" ? new Intl.PluralRules(locale).resolvedOptions().pluralCategories : [];
    const messagesById = new Map();
    for (const [file, messages] of Object.entries(files)) {
      const where = `${locale}/${file}`;
      if (!isObject(messages) || Object.keys(messages).length === 0) {
        errors.push(`${where} must contain a nonempty object of messages`);
        continue;
      }
      const source = Object.hasOwn(base, file) && isObject(base[file]) ? base[file] : {};
      const sourceKeys = Object.keys(source);
      const requiredKeys = new Set(sourceKeys);
      for (const key of sourceKeys) {
        if (!key.endsWith("_other")) continue;
        const stem = key.slice(0, -"_other".length);
        for (const category of requiredPluralCategories) requiredKeys.add(`${stem}_${category}`);
      }
      for (const key of requiredKeys) {
        if (!Object.hasOwn(messages, key)) errors.push(`${where} is missing ${key}`);
      }
      for (const [key, value] of Object.entries(messages)) {
        const sourceKey = Object.hasOwn(source, key) ? key : key.replace(PLURAL_SUFFIX, "_other");
        const hasSource = Object.hasOwn(source, sourceKey);
        if (!hasSource) errors.push(`${where} has unexpected ${key}`);
        const id = desktopMessageKey(file, key);
        if (messagesById.has(id)) errors.push(`${where} ${key} duplicates the message ID ${id}`);
        messagesById.set(id, value);
        if (typeof value !== "string" || !value.trim()) {
          errors.push(`${where} ${key} must be a nonempty string`);
          continue;
        }
        if (/[{}]/.test(value.replace(PLACEHOLDER, ""))) errors.push(`${where} ${key} has an invalid placeholder`);
        if (LEGACY_FORMAT.test(value)) errors.push(`${where} ${key} uses a positional format specifier`);
        const original = hasSource ? source[sourceKey] : undefined;
        if (locale === config.defaultLocale || typeof original !== "string") continue;
        // These exceptions preserve previously shipped wording for specific translations.
        const exception = group === "desktop" ? config.legacyCopyExceptions?.[locale]?.[id] : undefined;
        const expected = placeholders(original)
          .filter(name => !exception?.omittedPlaceholders?.includes(name))
          .map(name => exception?.renamedPlaceholders?.[name] ?? name)
          .sort();
        const actual = placeholders(value);
        if (actual.join(",") !== expected.join(",")) errors.push(`${where} ${key} has different placeholders`);
        for (const [term, pattern] of brandPatterns) {
          if (pattern.test(original) && !pattern.test(value) && !exception?.omittedBrands?.includes(term)) {
            errors.push(`${where} ${key} must preserve "${term}"`);
          }
        }
      }
    }
    for (const [key, value] of messagesById) {
      if (!key.endsWith(".win32") || typeof value !== "string") continue;
      const unqualified = messagesById.get(key.slice(0, -".win32".length));
      if (typeof unqualified !== "string" || placeholders(value).join(",") !== placeholders(unqualified).join(",")) {
        errors.push(`${locale} ${key} must match its base message's placeholders`);
      }
    }
  }
  return errors;
}

export function loadCatalogs(group, root = I18N_ROOT) {
  const readJson = path => JSON.parse(readFileSync(path, "utf8"));
  const config = readJson(resolve(root, "config.json"));
  const groupDirectory = resolve(root, group);
  const catalogs = Object.fromEntries(readdirSync(groupDirectory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(({ name: locale }) => {
      const directory = resolve(groupDirectory, locale);
      const files = readdirSync(directory).filter(file => file.endsWith(".json")).sort();
      return [locale, Object.fromEntries(files.map(file => [file, readJson(resolve(directory, file))]))];
    }));
  const errors = validateCatalogs(config, catalogs, group);
  if (errors.length) throw new Error(errors.map(error => `${group}: ${error}`).join("\n"));
  return { config, catalogs };
}

export function loadDesktopCatalogs(root = I18N_ROOT) {
  return loadCatalogs("desktop", root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    for (const group of CATALOG_GROUPS) {
      const { config } = loadCatalogs(group);
      console.log(`${group} i18n validated (${config.supportedLocales.join(", ")})`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
