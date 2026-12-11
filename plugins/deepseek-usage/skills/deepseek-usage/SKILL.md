---
name: deepseek-usage
description: Find DeepSeek balance and OpenCode tokens in BB's Provider usage widget.
---

Open the built-in Provider usage widget in the sidebar footer and select the machine holding the DeepSeek API key. The DeepSeek badge shows account-wide prepaid balance and local OpenCode tokens for the last 24 hours when Model Usage reports them.

Use the secure BB secret form to store DEEPSEEK_API_KEY in ~/secrets/deepseek-api.env on the machine. An existing mode-0600 raw key at ~/secrets/deepseek-opencode.key also works. Never read or print either file to verify it. Use the widget's Refresh action.
