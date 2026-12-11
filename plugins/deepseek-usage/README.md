# DeepSeek Usage

A source for the built-in BB **Provider usage** widget. The DeepSeek badge shows the official prepaid balance and, when Model Usage has local recordings, the past 24 hours of tokens from OpenCode's `deepseek-personal` profile on that machine. It counts DeepSeek Flash and DeepSeek V4 Pro. Select the execution machine in the widget. The balance is account-wide and the token count is local to that machine.

Use BB's secure secret form to write `DEEPSEEK_API_KEY` to `~/secrets/deepseek-api.env` on that machine. An existing raw key at `~/secrets/deepseek-opencode.key` also works. The file must have mode `0600`. The host sends the key only to the official DeepSeek balance endpoint. For token totals, install the Model Usage plugin. When a token count is unavailable, the badge shows just the balance.

Install from this monorepo with `bb plugin install <repository-source> --plugin deepseek-usage`. Readings refresh on demand and successful results are cached for one minute.
