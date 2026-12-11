While an agent works through a long turn, a second Claude reads the thread on the side. When it spots something with a real cost if you miss it, a card appears above the message box. Most of the time it stays quiet.

## What you get

- **Heads up** cards about the work in front of you: a decision the agent made without flagging it, or a result that may be off.
- **You should know** cards about how a system works, when that matters for what you are doing.
- **Learn more** opens the full note. **Chat in main session** puts the note in your message box so you can ask about it; nothing is sent for you.
- **Knew this already** asks the judge to stop raising that topic. **Dismiss** closes the card.
- **Past notes** in each thread's menu lists that thread's last 20 notes, so a dismissed or ignored note can be brought back.
- If checks stop working (Claude Code missing, signed out or out of usage), a card in the thread says so once, and goes away when a check succeeds.

## How it works

A check runs at every 6th tool call within a turn, so turns with fewer than 6 tool calls are never checked, and a thread with a card on screen is not checked again until the card closes. The judge sees the recent part of the thread (up to 40,000 characters; each tool output trimmed to 300 and each message to 4,000), the notes it already showed there, and the topics you marked as known. It replies with one note or nothing. After three ignored notes in a row it checks half as often, until you act on one.

It watches every visible thread in bb, whichever agent runs it, Codex included. To stop it, disable the plugin.

## Requirements and costs

- Claude Code installed and signed in on the judge machine: by default the machine bb runs on. Set another with `bb plugin config you-should-know set judgeHost <host id>`, or point to the executable with `BB_CLAUDE_CODE_EXECUTABLE`.
- Each check is one `claude -p` call to Claude Opus 5.5 on your Claude Code login. On a subscription it counts toward the same usage limits as your other Claude work; with an API key you pay per token. At most two checks run at once.
- Thread excerpts, including other agents' threads, go to Anthropic through Claude Code under your account's terms. Notes stay in bb's storage on your machine; note text is never written to the log.

## Check that it works

`bb you-should-know check <thread-id>` runs a check now and prints the result or the error, such as Claude Code not being found or not signed in. `bb you-should-know known` lists the topics you marked as known.
