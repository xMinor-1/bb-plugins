Restarts a thread that stopped on a usage limit, on any provider and model, at the moment the
limit lifts.

## What you get

- A failed turn is retried shortly after the reset, for every agent: also for ones that report a
  usage limit as plain text, with no structured rate limit for bb's built-in Provider retry.
- The reset time is read from wherever the provider wrote it: a time in the message, a JSON field,
  a `Retry-After`, or a relative "try again in 1h 2m". A time printed without a zone is read in
  the server's zone, or in China Standard Time for the GLM Coding Plan, whose wording is known.
- A limit with no time to wait for is polled: the wait starts at the initial polling interval
  you set (default one minute) and doubles up to the longest polling interval, so a per-minute or
  concurrency limit clears fast and a usage window is still covered.
- Threads that failed together wake with a random spread instead of at once.
- Credit and spend limits are left alone: there is nothing to wait for.

## How it works with the built-in retry

Keep bb's built-in Provider retry on. On every failed turn this plugin waits for its decision and
steps in only where it declined. When the built-in queued a retry, this plugin does nothing, so
the two never queue two retries for one turn. When another turn starts while a retry is still
waiting, the retry is cancelled.

The retry is an ordinary queued row: it survives a restart, shows its reason on the thread's queue
card, and can be sent now or cancelled there.

## Commands and settings

`bb usage-limit-retry status` lists the scheduled retries, `simulate` shows what a provider error
would schedule, and `sweep` re-checks the threads in error now, for failures that happened before
the plugin was there.

Settings: the longest wait you accept, the attempt limit, the first and longest polling
intervals, the delay after the reset, the spread, and the providers to handle.
