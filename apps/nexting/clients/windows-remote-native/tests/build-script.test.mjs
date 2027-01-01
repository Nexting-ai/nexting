import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('compiler lookup lets vswhere finish before its exit code is read', () => {
  // Piped directly, Select-Object -First stops vswhere early: $LASTEXITCODE is then not 0
  // and the installation it already printed is thrown away.
  const source = readFileSync(new URL('../scripts/build.ps1', import.meta.url), 'utf8');
  assert.match(
    source,
    /\$installation = \(\(& \$vswhere [^()|]+\) \| Select-Object -First 1\)\r?\n\s+if \(\$LASTEXITCODE -eq 0 -and \$installation\)/,
  );
});
