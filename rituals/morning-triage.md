---
id: morning-triage
title: Morning triage
role: Code owner
description: What's new since yesterday, what's blocking, and what to clear or defer
allowedTools: get_my_work, get_review_queue, get_review, get_spec, diff_spec, list_notifications, snooze_notifications, mark_notifications_done, defer_review_item, search
---

## 1. What's new
action: needs_you
tools: get_my_work
exit: New and changed items have been named.

## 2. What's blocking
action: blocking
tools: get_review_queue
exit: Blocking reviews have been read with their reasons.

## 3. Pick an item
action: queue_top
prompt: Which one should we look at? Say "the first one", or name it.
tools: get_spec, get_review
exit: One item is in focus.

## 4. Clear or defer
action: decide
prompt: Defer it, or move on?
tools: defer_review_item, snooze_notifications, mark_notifications_done
exit: An item has been deferred or cleared after a spoken confirmation.
