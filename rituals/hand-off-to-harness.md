---
id: hand-off-to-harness
title: Hand off to Claude Code
role: A beginner
description: Give the plan to Claude Code and follow it
allowedTools: list_sessions, get_session, start_session, resume_session
---

## 1. Choose the task
action: none
prompt: Tell me which task or plan to hand over. I will build the prompt and read it back — nothing starts until you say yes.
tools: list_sessions
exit: A task and repo are chosen.

## 2. Read back and start the session
action: handoff
prompt: I will start a Claude Code session in your repo with permission prompts left on and only the tools you approve.
tools: start_session
exit: A Claude Code session has started (or you cancelled it).
