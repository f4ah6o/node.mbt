import type { Segment } from './out/sample/Segment.js';
import type { Total } from './out/sample/Total.js';
import type { LedgerClient } from './out/sample/Ledger.js';

const request: Segment = { name: '一覧', inputs: [11, 31], mode: 'MODE_SUM' };
const response: Total = { value: '42', notes: { label: '確認' }, revision: 1 };
type ClientMethod = LedgerClient['Sum'];
console.log(request.name, response.notes?.label);
