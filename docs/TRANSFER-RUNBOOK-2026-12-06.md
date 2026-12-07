# The founder's real NEAR Intents transfer — runbook (2026-12-06)

This is the exact procedure for the real (not dry) transfer that stage 1 item 1 / Next up 6 waits on.
It measures what `docs/VERIFIED-BASE-FACTS.md` Addendum 39 lists, and puts each reading in its row
there. It is written for the founder to run himself, in his own terminal and his own wallets.

`CLAUDE.md` rule 1 still holds: nothing here constructs, signs or broadcasts a transaction. Every
command below is a **public read** or a **quote request**. A quote request issues a deposit address;
it moves no money. The only signing step is the founder's own Zcash wallet send, made by him from a
wallet he controls. `CLAUDE.md` rule 2 also holds: **no private key, seed phrase, keystore file,
keystore password or API secret goes into this file, into a shell variable, or onto the screen.** If
any step asks for one, stop; no step here needs one.

Abbreviations: ZEC = Zcash's native coin; SPL = Solana Program Library (Solana's token standard);
UTC = Coordinated Universal Time; JSON = JavaScript Object Notation; RPC = remote procedure call;
HTTP = Hypertext Transfer Protocol; 1Click = NEAR Intents' quote-and-deposit service; zatoshi = one
100,000,000th of a ZEC (ZEC has 8 decimals, `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §1).

---

## 0 · What is already recorded, and what this changes

| Item | Recorded now | Source |
|---|---|---|
| Minimum amount the service quoted | 0.00132 ZEC (0.001 and 0.0001 refused `Amount is too low for bridge, try at least 132000`) | 2026-11-23, `ZEC-ROUTES-PARTIAL-2026-11-22.md` §6.1 |
| Largest amount read | none found up to 100 ZEC | same, §6.1 |
| Fee into Solana | sent − 1,255 zatoshi (flat across 0.1 / 1 / 10 / 100 ZEC); 1,247 at 20:20 UTC | same, §6.1 |
| Refund fee on that route | 32,000 zatoshi | same, §6.1 |
| Time estimate into Solana | 452 s — the service's figure, **not a measured delay** | same, §6.1 |
| Minimum deposit window | 30 min | D27 (founder, 2026-11-26); `ENTRY_MIN_DEPOSIT_WINDOW_MS` |
| Slippage allowance | 1 % (100 bps) | D27; `ENTRY_SLIPPAGE_BPS` |
| Request deadline | 2 h | `ENTRY_REQUEST_DEADLINE_MS`; accepted in every 2026-11-23 read |
| Signer set | unread; docs say "MPC Network node operators jointly hold the bridge key", operators unnamed, no threshold | 2026-11-22, §2 |

**Which wallet.** The founder's own Zcash wallet, holding ZEC at a **transparent mainnet address
(t1 or t3)** — shielded and unified addresses are not supported by this route (2026-11-22, §2; a
Sapling `zs…` refund address was refused on 2026-11-23, §6.1). The Solana wallet is his own, and must
be a wallet address, **not** the ZEC mint
`A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` (naming the mint is what broke every 2026-11-22 quote,
§6.1). The refund address is his own transparent t1/t3 address; it may be the same address he sends
from.

**Which amount.** Choose any amount inside the recorded range: at least 0.00132 ZEC, with no maximum
found up to 100 ZEC (2026-11-23). The example below uses `AMOUNT_ZATOSHI=1000000` (0.01 ZEC) only as a
shell variable; it is an example, not a recommendation. The smallest useful delay measurement needs
one transfer; the refund run (Run B) deliberately sends less than its quote, and the late run (Run C)
should use only an amount the founder is willing to lose if the service's "funds may be lost" is
literal.

**Clock.** Every timestamp is UTC, from `date -u`. The delay is measured between two real timestamps,
not between two estimates: the Zcash send and the Solana arrival.

---

## 1 · The fields the deposit UI asks for, and what each records

Oilskin's in-app entry (`web/components/ZecBridgeIn.tsx`) asks for the first three rows. The rest are
fixed product settings the page sends, echoed back in the quote's `quoteRequest`; they are shown so
the founder can check the answer is for the request he meant.

| Field (request key) | What is entered | What the quote records | Where it appears |
|---|---|---|---|
| Amount (`amount`) | ZEC as zatoshi, e.g. `1000000` = 0.01 ZEC | `quote.amountIn` must equal it; `amountInFormatted`, `amountInUsd` | The exact amount to send |
| Solana recipient (`recipient`, `recipientType: DESTINATION_CHAIN`) | The founder's own Solana wallet, base58, not the mint | Echoed as `quoteRequest.recipient`; delivery is to this wallet | The hold page's `recipient` |
| Refund address (`refundTo`, `refundType: ORIGIN_CHAIN`) | A transparent mainnet t1/t3 Zcash address | Echoed as `quoteRequest.refundTo`; a short or failed swap refunds here, less `refundFee` | The hold page's `refundTo` |
| Origin asset (`originAsset`, `depositType: ORIGIN_CHAIN`) | fixed: `nep141:zec.omft.near` | Echoed; names native ZEC on Zcash, 8 decimals | — |
| Destination asset (`destinationAsset`, `recipientType: DESTINATION_CHAIN`) | fixed: `1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` | Echoed; the Solana ZEC mint Kamino's market accepts | — |
| Allowance (`slippageTolerance`) | fixed: `100` (1 %) | Determines `quote.minAmountOut` = floor(`amountOut` × 0.99) in every 2026-11-23 read | The least that may be delivered |
| Request deadline (`deadline`) | `now + 2 h`, ISO 8601 UTC | Echoed; per the specification, when a refund begins if the swap is not complete | The send-by time, with the deposit deadline |
| Real vs dry (`dry`) | `false` for this run | `false`; a `true` answer that carries a deposit address is refused by the code | — |

A real quote also returns, under `quote`: `depositAddress` (the t1/t3 address to send to),
`depositMemo` (absent in every read; the page refuses one), `deadline` (when the address becomes
inactive and "funds may be lost"), and `timeWhenInactive` (when it "becomes cold"). These four have
never been observed; Run A records them.

---

## 2 · Run A — the main transfer, minute by minute

Do this once, end to end. Keep `real-quote.json` and `status-log.jsonl`: the specification asks that
the signed quote be kept "in order to resolve any disputes or mistakes" (§6.3). D27's "an issued quote
is not stored in the browser" is about browser storage; the founder keeping the response in his own
files is the specification's instruction, and the response holds only public addresses.

### T−1 day

1. Confirm the Zcash wallet holds ZEC at a transparent t1/t3 address, and that the wallet can show a
   transaction id and its time.
2. Confirm the Solana wallet address. Do not use the ZEC mint as the recipient.
3. Read `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §6 (the fifteen dry quotes and their shapes) and
   Addendum 39 rows 1–8.

### T−30 min — set up, no request yet

Open a terminal and set only public values (no key material):

```sh
export ONECLICK='https://1click.chaindefuser.com'
export ZEC_NATIVE='nep141:zec.omft.near'
export ZEC_SOLANA='1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS'
export AMOUNT_ZATOSHI=1000000            # example 0.01 ZEC; recorded minimum 0.00132 ZEC (2026-11-23)
export REFUND_TO='t1...'                 # the founder's own transparent Zcash address
export SOLANA_RECIPIENT='...'            # the founder's own Solana wallet, not the ZEC mint
date -u +"%Y-%m-%dT%H:%M:%SZ"
```

Record that UTC stamp as **T_setup**. Optionally ask one dry quote first, to see the day's fee with no
deposit address issued:

```sh
DEADLINE=$(date -u -v+2H +"%Y-%m-%dT%H:%M:%SZ")   # macOS; on GNU date use: date -u -d '+2 hours' +"%Y-%m-%dT%H:%M:%SZ"
jq -n --arg a "$AMOUNT_ZATOSHI" --arg r "$REFUND_TO" --arg w "$SOLANA_RECIPIENT" --arg d "$DEADLINE" \
  '{dry:true, swapType:"EXACT_INPUT", slippageTolerance:100,
    originAsset:"nep141:zec.omft.near", depositType:"ORIGIN_CHAIN",
    destinationAsset:"1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS",
    amount:$a, refundTo:$r, refundType:"ORIGIN_CHAIN",
    recipient:$w, recipientType:"DESTINATION_CHAIN", deadline:$d}' > dry-request.json

curl -sS -X POST "$ONECLICK/v0/quote" \
  -H 'content-type: application/json' --data @dry-request.json \
  -o dry-quote.json -w 'HTTP %{http_code}\n'
jq '{timestamp, timeEstimate:.quote.timeEstimate, withdrawFee:.quote.withdrawFee, refundFee:.quote.refundFee, amountOut:.quote.amountOut, minAmountOut:.quote.minAmountOut}' dry-quote.json
```

Record: **T_dry**, HTTP status (201 was observed 2026-11-23), `timeEstimate`, `withdrawFee`,
`refundFee`. This is Addendum 39 row 15's date stamp for the run.

### T−20 min — ask the real quote

Change `dry` to `false` and ask again. This issues a live deposit address.

```sh
DEADLINE=$(date -u -v+2H +"%Y-%m-%dT%H:%M:%SZ")
jq -n --arg a "$AMOUNT_ZATOSHI" --arg r "$REFUND_TO" --arg w "$SOLANA_RECIPIENT" --arg d "$DEADLINE" \
  '{dry:false, swapType:"EXACT_INPUT", slippageTolerance:100,
    originAsset:"nep141:zec.omft.near", depositType:"ORIGIN_CHAIN",
    destinationAsset:"1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS",
    amount:$a, refundTo:$r, refundType:"ORIGIN_CHAIN",
    recipient:$w, recipientType:"DESTINATION_CHAIN", deadline:$d}' > real-request.json

date -u +"%Y-%m-%dT%H:%M:%SZ"                                    # T_quote_requested
curl -sS -X POST "$ONECLICK/v0/quote" \
  -H 'content-type: application/json' --data @real-request.json \
  -o real-quote.json -w 'HTTP %{http_code}\n'
date -u +"%Y-%m-%dT%H:%M:%SZ"                                    # T_quote_received
```

Read it and check it is for this request (the code does the same checks; do them by eye too):

```sh
jq '{correlationId, timestamp, signature,
     request:.quoteRequest,
     depositAddress:.quote.depositAddress,
     depositMemo:.quote.depositMemo,
     deadline:.quote.deadline,
     timeWhenInactive:.quote.timeWhenInactive,
     amountIn:.quote.amountIn, amountOut:.quote.amountOut, minAmountOut:.quote.minAmountOut,
     timeEstimate:.quote.timeEstimate, withdrawFee:.quote.withdrawFee, refundFee:.quote.refundFee,
     amountInUsd:.quote.amountInUsd, amountOutUsd:.quote.amountOutUsd}' real-quote.json
```

- If `depositAddress` is absent or not t1/t3, **stop**; do not send.
- If `depositMemo` is present, **stop**; Oilskin's page refuses that shape and so should this run.
- Record `timestamp`, `correlationId`, `signature`, `deadline`, `timeWhenInactive`,
  `minAmountOut`, `withdrawFee`, `refundFee`.

```sh
export DEPOSIT_ADDRESS=$(jq -r '.quote.depositAddress' real-quote.json)
export DEPOSIT_MEMO=$(jq -r '.quote.depositMemo // empty' real-quote.json)
export DEPOSIT_DEADLINE=$(jq -r '.quote.deadline' real-quote.json)
printf 'deposit %s\ndeadline %s\n' "$DEPOSIT_ADDRESS" "$DEPOSIT_DEADLINE"
```

**Screenshot S1** now: the whole `jq` output above, with the terminal's UTC time visible. This is
Addendum 39 row 1.

### T−15 min — read the status before sending

```sh
STATUS_URL="$ONECLICK/v0/status?depositAddress=$DEPOSIT_ADDRESS"
[ -n "$DEPOSIT_MEMO" ] && STATUS_URL="$STATUS_URL&depositMemo=$DEPOSIT_MEMO"

date -u +"%Y-%m-%dT%H:%M:%SZ"
curl -sS "$STATUS_URL" -o status-pre.json -w 'HTTP %{http_code}\n'
jq '{status, updatedAt, swapDetails}' status-pre.json
```

Record the status and `updatedAt`. A real address before any deposit has never been read; whatever it
returns here is Addendum 39 row 8's first data point. **Screenshot S2.**

### T−10 min — prepare the send

Open the Zcash wallet, paste `DEPOSIT_ADDRESS` from `real-quote.json` (not from memory), and compare
every character. Set the amount to exactly `AMOUNT_ZATOSHI` (the quote's `amountIn`). Do not add or
remove a zatoshi. **Screenshot S3**: the wallet's send screen, showing the full address, the exact
amount, and the network fee. This is where the network fee and the confirmation requirement are first
seen; both are Addendum 39 rows 5 and 7.

### T−0 — send

```sh
date -u +"%Y-%m-%dT%H:%M:%SZ"     # T_send_before: immediately before confirming
```

Confirm the send in the wallet, then at once:

```sh
date -u +"%Y-%m-%dT%H:%M:%SZ"     # T_send_after: immediately after broadcast
```

Copy the wallet's transaction id and any time it shows. **Screenshot S4**: the wallet's sent screen
with the transaction id and the time. If the wallet shows its own timestamp, record it and say which
basis the delay uses (wallet time, else `T_send_after`).

### T+0 to arrival — poll the status

First check comes 5 s after issue in the page; here, every 30 s is enough. Each line is timestamped
locally, then the bridge's own `status` and `updatedAt`:

```sh
while true; do
  printf '%s ' "$(date -u +%FT%TZ)"
  curl -sS "$STATUS_URL" | jq -c '{status, updatedAt}'
  sleep 30
done
```

Stop with Ctrl-C on `SUCCESS`, `REFUNDED` or `FAILED`. To keep the whole record, run it as:

```sh
while true; do
  T=$(date -u +%FT%TZ)
  B=$(curl -sS "$STATUS_URL")
  printf '%s\t%s\n' "$T" "$(printf '%s' "$B" | jq -c '{status, updatedAt, swapDetails}')" | tee -a status-log.jsonl
  printf '%s\n' "$B" | jq -r '.status' | grep -Eq '^(SUCCESS|REFUNDED|FAILED)$' && break
  sleep 30
done
```

Record, from `status-log.jsonl`:

- the first time `KNOWN_DEPOSIT_TX` appears, and its `updatedAt` — the bridge has seen the Zcash
  transaction (Addendum 39 rows 7 and 8);
- the first `PROCESSING`, then the first `SUCCESS` and its `updatedAt`;
- the gap between `KNOWN_DEPOSIT_TX` and `PROCESSING` (a lower bound on the confirmation wait, not the
  count);
- every `originChainTxHashes` / `destinationChainTxHashes` entry.

**Screenshot S5** at each state change.

### Arrival — the measured delay

When `SUCCESS` appears, get the delivery transaction's own block time (the Solana arrival) and the
token balance:

```sh
DEST_TX=$(curl -sS "$STATUS_URL" | jq -r '.swapDetails.destinationChainTxHashes[0].hash // empty')
echo "$DEST_TX"

curl -sS https://api.mainnet-beta.solana.com \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":["'"$DEST_TX"'",{"encoding":"jsonParsed","maxSupportedTransactionVersion":0}]}' \
  | jq '{slot, blockTime, blockTimeUtc:(.blockTime|todate)}'

curl -sS https://api.mainnet-beta.solana.com \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"getTokenAccountsByOwner","params":["'"$SOLANA_RECIPIENT"'",{"mint":"A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS"},{"encoding":"jsonParsed"}]}' \
  | jq '.result.value[].account.data.parsed.info.tokenAmount'
```

`blockTime` is the arrival in Unix seconds; `todate` renders it UTC. **Screenshot S6**: the wallet's
new token balance, the destination transaction id, and the status page at `SUCCESS`.

Compute and write down:

- **delay = arrival `blockTime` − T_send_after** (or the wallet's own send time, stated);
- the bridge's `timeEstimate` beside it (452 s was the 2026-11-23 figure);
- whether `amountOut` arrived, and whether it was at or above `minAmountOut`;
- the total cost = `amountIn` − arrived − the Zcash network fee (the wallet shows that fee).

These are Addendum 39 rows 2, 4, 5, 7 and 8.

---

## 3 · Run B — the refund path (a deliberately short deposit)

Do this as a **separate** quote, after Run A is complete. It answers "where does a refund land, how
long does it take, and what does it cost" (`ZEC_ENTRY_OPEN_QUESTIONS` item 4).

1. Ask a real quote for `AMOUNT_ZATOSHI=1000000` (0.01 ZEC) exactly as in Run A, saving it as
   `refund-quote.json`. Record its `refundFee`, `depositAddress`, `deadline` and `timeWhenInactive`.
2. Send **less than the quoted amount** to that deposit address — for example half, 0.005 ZEC. The
   point is that the deposit is short of the quote, not below the quote minimum. Record `T_send`.
3. Poll the status exactly as in Run A until `INCOMPLETE_DEPOSIT`, then `REFUNDED` (or `FAILED`).
   Record:
   - the first `INCOMPLETE_DEPOSIT` and its `updatedAt`;
   - the first `REFUNDED` and its `updatedAt`;
   - **where the refund landed** (the Zcash address in the refund transaction) and whether it is the
     `refundTo` that was sent;
   - **how long** from `T_send` to the refund arriving in the wallet;
   - **what it cost**: the received amount against the sent amount, and the quote's `refundFee`
     (32,000 zatoshi was recorded 2026-11-23).
4. **Screenshots S7** (the short-deposit quote), **S8** (`INCOMPLETE_DEPOSIT` then `REFUNDED`), **S9**
   (the refund in the Zcash wallet, with its transaction id and time).

If no refund appears within a period the founder is willing to wait, record that fact and the status
at the last read; do not infer a time. These are Addendum 39 row 9.

---

## 4 · Run C — a late deposit (after the deadline)

This is the only run that can lose money by design: the specification says the deposit address becomes
inactive at `deadline` and "funds may be lost" (§6.3). The founder decides whether to run it, when, and
with how small an amount.

1. Ask a real quote and keep `deadline` (`DEPOSIT_DEADLINE`). Do **not** send before it.
2. Wait until after `DEPOSIT_DEADLINE` (and, if the quote gave one, after `timeWhenInactive`).
3. Send the smallest amount the founder accepts losing, from the same transparent wallet.
4. Poll the status for as long as he is willing. Record:
   - the status before the send and every status after it, with `updatedAt`;
   - whether a `KNOWN_DEPOSIT_TX` ever appears;
   - whether the funds arrive, are refunded, are held, or the address answers `404`;
   - what the wallet and the bridge each show.
5. **Screenshot S10** at each state.

This is Addendum 39 row 10. If the service refuses to credit it and never refunds it, that is the
answer; write it as observed.

---

## 5 · The signer-source read (not a transfer measurement)

The transfer cannot answer this: nothing in a quote or a status answer names the signers (§6.4,
question 3). The recorded statement is only "MPC Network node operators jointly hold the bridge key",
with **the operators unnamed and no threshold given** (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §2, read
2026-11-22). The bridging overview also lists Zcash under "POA Bridge", a conflict §2 records.

```sh
open https://docs.near-intents.org
```

Read, and record for each: the exact URL, the date read, and the exact sentence.

- the withdrawals-to-exchanges page and the Omni Bridge pages (where §2's statement was found);
- the security page (which says "audited by independent security firms" without naming them, §2);
- the risk-and-compliance page (screening providers);
- the terms of service (restricted persons and jurisdictions);
- `partners.near-intents.org` (the partner route; a key is D27's later question, never put in a
  variable here).

The answer wanted is: **who holds and signs the bridge key, how many operators, and what threshold** —
and, separately, **who mints the Solana ZEC token and what backs it**. If no page names them, write
"not stated at <URL>, read <date>" and the question stays open. This is Addendum 39 row 11.

Screening (row 12) has no procedure: it is observed only if a deposit is actually held. Record any
`INCOMPLETE_DEPOSIT`, hold, or unexplained delay with its screenshots and status log; do not
speculate about the cause.

---

## 6 · Screenshot log

Name every file `YYYY-MM-DDTHHMMSSZ-S<n>-<what>.png`, UTC.

| # | When | What it must show | Addendum 39 row |
|---|---|---|---|
| S1 | Real quote received | Full `jq` output: `timestamp`, `correlationId`, `signature`, `depositAddress`, `deadline`, `timeWhenInactive`, `amountOut`, `minAmountOut`, fees; terminal UTC time | 1, 4, 5, 13 |
| S2 | Before sending | Status answer and `updatedAt` for the issued address | 8 |
| S3 | Before confirming the send | Wallet send screen: full address, exact amount, network fee | 5, 7 |
| S4 | Immediately after broadcast | Wallet sent screen: transaction id and time | 2 |
| S5 | Each status change | `status` and `updatedAt`; any chain transaction hashes | 7, 8 |
| S6 | On `SUCCESS` | Wallet token balance, Solana transaction id, status page | 2, 4 |
| S7 | Run B quote | Short-deposit quote, `refundFee`, address, deadline | 9 |
| S8 | Run B status | `INCOMPLETE_DEPOSIT` then `REFUNDED`, with `updatedAt` | 9 |
| S9 | Run B refund | Zcash wallet refund, transaction id and time | 9 |
| S10 | Run C | Status after the late send, at each change | 10 |

---

## 7 · Where each reading goes

Every reading goes into the row of `docs/VERIFIED-BASE-FACTS.md` Addendum 39 named here. Quote the
date and the raw value; if the reality differs from the recorded default, say so in the row's last
column and in §8 of `docs/MASTER-PLAN.md` if a product setting must change.

| Measurement | What is written down | Addendum 39 row |
|---|---|---|
| Real quote's deposit fields | `depositAddress`, `depositMemo` (absent?), `deadline`, `timeWhenInactive`, with `timestamp` | 1 |
| Send → arrival delay | `T_send_after` (UTC), Solana `blockTime`, the difference in seconds, beside `timeEstimate` | 2 |
| 30-minute window | Whether the send fit inside the returned deadline, and how much room was left | 3 |
| 1 % allowance | `amountOut` vs delivered; whether delivery met `minAmountOut` | 4 |
| Cost on the way in | `amountIn` − received, the `withdrawFee`, the Zcash network fee; compare with 1,255 zatoshi | 5 |
| Refund start | Whether a refund began at the request deadline, the deposit deadline, or elsewhere | 6 |
| Confirmations | Whether `KNOWN_DEPOSIT_TX` to `PROCESSING` gives a bound; the count if any page or status names it | 7 |
| Status sequence | Every state with `updatedAt`; the real 200 answer's shape | 8 |
| Refund | Landing address, duration (seconds), received vs sent, `refundFee` | 9 |
| Late deposit | Every status after the deadline; arrival, refund, hold or loss | 10 |
| Signer source | Exact URL, date, sentence; operators, count, threshold; minter and backing | 11 |
| Screening | Anything held, with the status log; otherwise "not exercised" | 12 |
| Quote shapes | HTTP status, body keys, echo keys, refusal shape; any key not in `ONECLICK_ECHO_KEYS` | 13 |
| Amount range | The quote's `minAmountIn` and any refusal message, with date | 14 |
| USD figures | `amountInUsd` / `amountOutUsd`, with `timestamp` | 15 |

**Close.** When all runs are written into Addendum 39, the next step is not this runbook: it is a
`VERIFIED-ZEC-ROUTES-<date>.md` that answers every `ZEC_ENTRY_OPEN_QUESTIONS` item and carries
`ZEC_ENTRY_FACTS_READY_LINE`, plus Door 1's own line. Until then both locks stay shut.
