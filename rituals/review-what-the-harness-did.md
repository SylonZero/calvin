---
id: review-what-the-harness-did
title: Review what the harness did
role: Beginner
description: See which Claude Code sessions exist, what the latest one changed, and what it means
allowedTools: list_sessions, get_session, get_session_changes, get_repo, list_pull_requests, list_changed_files
---

## 1. What changed
action: harness_review
prompt: I will look at your latest Claude Code session and explain what changed in plain language.
tools: list_sessions, get_session_changes
exit: You have heard what the harness changed.
