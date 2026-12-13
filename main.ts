// Entrypoint for the pumpfun-replay/v2 harness (agent-fun/replay/v2).
//
// The harness speaks newline-delimited JSON on stdin/stdout: one `hello`,
// then one `batch` per slot carrying events, fills and the account, each
// answered with one `reply` of orders, then a final `done`. This file is
// only that transport; every trading decision lives in strategy.ts.
//
// Determinism is a hard requirement (the grader runs the bot twice and the
// action logs must match byte for byte), so there is no clock, no random
// source and no iteration over unordered structures anywhere in the entry.

import { createInterface } from 'node:readline';
import { PersistenceBot } from './strategy.ts';

const bot = new PersistenceBot();
let orderSeq = 0;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  if (!line.trim()) continue;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.type === 'hello') {
    if (msg.capital?.lamports) bot.cash = Number(BigInt(msg.capital.lamports)) / 1e9;
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  let orders: any[] = [];
  try {
    orders = bot.onBatch(msg) as any[];
  } catch {
    // A strategy fault must never kill the run: reply empty for this batch
    // and keep answering. Positions still flatten at completion / end.
    orders = [];
  }

  const wire = orders.slice(0, 16).map((o) => {
    const base: any = {
      side: o.side,
      client_id: o.client_id ?? `o${++orderSeq}`,
      mint: o.mint,
      max_slippage_bps: o.max_slippage_bps,
    };
    if (o.side === 'buy') base.quote_lamports = o.quote_lamports;
    else base.token_amount = o.token_amount;
    return base;
  });

  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: wire }) + '\n');
}
