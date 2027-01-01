// The build ships its own copy of the shared file, so an installed bridge needs nothing around it.
import { copyFileSync } from 'node:fs';
import { receipt } from '../src/receipt-path.mjs';

copyFileSync(receipt, new URL('../dist/turn-receipt.mjs', import.meta.url));
