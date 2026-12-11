# You should know

A [bb](https://getbb.app) plugin. While an agent works through a long turn, a second Claude reads the thread and, when it finds something you should know, shows a short card above the message box.

See [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) for what it does, how it works, and what it costs.

The idea comes from the "You should know" notes in Claude Code's terminal app; the prompt and code here are written from scratch.

## Install

```sh
bb plugin install https://github.com/humanbeeng/bb-you-should-know
```

Needs Claude Code installed and signed in on the machine bb runs on (or on the machine set with `bb plugin config you-should-know set judgeHost <host id>`). Run `bb you-should-know check <thread-id>` once to confirm it works.

## Develop

```sh
npm install
npx tsc --noEmit -p .
bb plugin build .
```
