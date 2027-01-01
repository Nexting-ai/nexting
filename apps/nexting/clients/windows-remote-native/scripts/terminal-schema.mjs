import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// The fixtures live at the repository root, wherever this folder sits below it.
let fixtures;
for (let up = '../../'; up.length < 64; up += '../') {
  fixtures = new URL(up + 'shared/remote-terminal/fixtures/', import.meta.url);
  if (existsSync(fixtures)) break;
}
const destination = new URL('../src/terminal_schema.hpp', import.meta.url);

function embedSchema(name, file) {
  const schema = JSON.stringify(JSON.parse(readFileSync(new URL(file, fixtures), 'utf8')));
  // Split on code point boundaries and join at runtime to stay below MSVC's
  // limits for both individual and concatenated literals.
  const chunks = schema.match(/.{1,2048}/gsu);
  const appends = chunks.map(chunk => `  schema += ${JSON.stringify(chunk)};`).join('\n');
  return `inline const std::string ${name} = [] {
  std::string schema;
  schema.reserve(${Buffer.byteLength(schema)});
${appends}
  return schema;
}();`;
}

const text = `// Generated from shared/remote-terminal/fixtures by terminal-schema.mjs.
#pragma once
#include <string>
namespace nexting::terminal {
${embedSchema('kHeaderSchema', 'header.schema.json')}
${embedSchema('kAdmissionSchema', 'admission.schema.json')}
}
`;

if (process.argv.includes('--check')) {
  if (readFileSync(destination, 'utf8').replaceAll('\r\n', '\n') !== text) {
    throw Error('terminal schema drift');
  }
} else {
  writeFileSync(destination, text);
}
