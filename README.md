# Pump.fun 6H Paper Sprint bot — Dec 17

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Gyokuen01/pump6h-dec17-87d6f123/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Gyokuen01/pump6h-dec17-87d6f123/reward.svg)

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123),
ranked by net PnL on the `pumpfun-forward-6h` replay with 10 SOL of paper money.

## Strategy

Most pump.fun coins bleed fees if traded often, so the bot trades rarely and
only into confirmed, sustained buy inflow:

- A coin must show, inside a ~480-slot window, at least ten distinct buyers,
  buy SOL dominating sell SOL (share at least 82%), at least 4 SOL of buy
  flow, and a curve price up 3–35% over the window.
- The real SOL reserve must be deep enough (12–86 SOL) that a meaningful
  order fits under the 1%-of-reserve order cap; size scales with signal
  strength (0.26–0.50 SOL, always capped by the reserve rule).
- Exits: hard stop at −7%, take-profit at +40%, a trailing stop once up 6%
  (sell on a 4% pullback from the peak), a time stop when a position goes
  nowhere, and an inflow-death exit when sell flow takes over.
- At most five open positions, a cooldown after every exit, no new entries
  late in the window, and everything flattened before the window ends.
- If real trades have not covered the 20-coin guardrail, tiny 0.02 SOL quick
  flips on the most active untouched coins fill the gap.

On the published dev window this graded at about −0.006 SOL net PnL locally
(26 coins, guardrails met), against a hold-cash baseline of 0.

## Running

`main.ts` speaks the `agent-fun/replay/v2` protocol: newline-delimited JSON
batches on stdin, one `reply` line with orders per batch on stdout. It is
fully deterministic — candidates sort by score then mint, with no randomness,
clock, network, or file access — so two runs produce byte-identical replies.

```sh
node main.ts
```
