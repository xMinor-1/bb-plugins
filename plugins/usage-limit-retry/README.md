# Usage Limit Retry

Restarts a thread that stopped on a usage limit, on any provider and model. Where the built-in
Provider retry sees no structured rate limit, this plugin reads the reset time from the
provider's error text and queues the retry for that moment.

## Why

bb's built-in Provider retry re-runs a failed turn when the provider reports a structured rate
limit with a known reset. An agent that reports a usage limit as plain text gets no retry: the
built-in declines the turn with `not-retryable`, and the thread sits in error after the limit has
lifted. One message of that kind, from OpenCode on the GLM Coding Plan:

```
Internal error: Usage limit reached for 5 hour. Your limit will reset at 2026-12-11 09:30:26
```

Nothing in it is a structured rate limit, and the time is in China Standard Time. This plugin
finds the limit in the words, reads the time, and queues the retry for shortly after it.

## What it does

- **Works next to the built-in.** On every failed turn it waits for the decision of the built-in
  Provider retry. When that one queued a retry, or declined on purpose (`beyond-maximum-wait`,
  `pool-unavailable`), this plugin does nothing. The two never queue two retries for one turn.
- **Any provider.** A failure counts as a limit by its category, by HTTP 429, or by the
  provider's own words: usage limit, rate limit, too many requests, quota, throttled.
- **The reset from wherever it is written.** The structured rate-limit state; a time in the
  text, in the server's zone, as UTC, or in UTC+8 for the GLM Coding Plan, whose wording is
  known; an ISO time with its zone; a Unix time in a JSON field; `retry_after` or `Retry-After`;
  or a relative wait such as `try again in 1h 2m`.
- **No time given: polling.** The wait starts at `initialPollSeconds` (default 60 seconds) and
  doubles up to `pollMinutes`, so a per-minute or concurrency limit clears fast and a usage window
  is still covered.
- **Credit limits are left alone.** A limit with credit words and no time to wait for is billing,
  not a usage limit.
- **A thread that moves on is left alone.** When another turn starts while a retry is still
  waiting, the retry is cancelled: the person, or another plugin, already moved the thread on.

The retry is an ordinary queued row. It survives a restart, appears on the thread's queue card
with its reason, and can be sent now or cancelled there.

## Install

```sh
bb plugin install git:https://github.com/xMinor-1/bb-plugins.git@main --plugin usage-limit-retry
```

Needs bb 0.48 or later. Keep the built-in Provider retry enabled: this plugin only complements it.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `maximumWait` | `6 hours` | No retry when the reset is farther away than this |
| `maxAttempts` | `12` | Attempts for one failed turn, counting the original one |
| `initialPollSeconds` | `60` | Starting wait between attempts when the provider gave no reset time |
| `pollMinutes` | `15` | Longest wait between attempts when the provider gave no reset time |
| `resetPadSeconds` | `30` | How long after the reset the retry goes out |
| `spreadSeconds` | `120` | Random extra wait, so threads that failed together do not wake together |
| `providers` | empty | Provider ids to handle, separated by commas or line breaks. Empty: every provider |

## Commands

```sh
bb usage-limit-retry status                 # retries this plugin has scheduled
bb usage-limit-retry simulate "<provider message>"   # what that error would schedule
bb usage-limit-retry sweep --dry-run        # threads in error now, and what a sweep would do
bb usage-limit-retry sweep                  # schedule their retries
```

`simulate` takes `--category`, `--status`, `--attempt` and `--provider` to match a real failure.

A sweep is for threads that failed while the plugin was not loaded, or before it was installed.
It re-reads the last error of every thread that sits in error now. A limit whose reset has passed
is retried at once; one still running is scheduled for its reset.

## How it works

On bb's `turn.failed` event the plugin reads the failed turn's last `provider/error` or
`system/error` event, because `turn.failed` carries classifications and not text. A failure that
is not a limit ends there. For a limit it asks the built-in Provider retry for its decision on
the same request through the discoverable `decision.get` RPC, checks the thread's queue for a
retry row, and only then calls `threads.retry` with the time the policy computed.

The policy is pure and unit-tested: times, randomness and the server's zone arrive as inputs.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

`test/hostile-input.test.ts` feeds megabytes of hostile error text: only the first 4000
characters are read, and every pattern on them is bounded.
