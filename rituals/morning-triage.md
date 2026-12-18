---
id: morning-triage
title: Morning triage
role: Code owner
description: What's new since yesterday, what's blocking, and what to clear or defer
allowedTools: get_my_work, get_review_queue, get_review, get_spec, diff_spec, list_notifications, snooze_notifications, mark_notifications_done, defer_review_item, search
---

## 1. What's new
say: Good morning
tools: get_my_work
exit: New and changed items have been named with a count per band.

## 2. What's blocking
say: What's blocking?
tools: get_review_queue
exit: Blocking reviews have been read with their reasons.

## 3. What changed
say: Tell me about the first one
tools: get_spec, get_review, diff_spec
exit: The top item is in focus and its changes are known.

## 4. Clear or defer
say: Defer the billing spec until tomorrow
tools: defer_review_item, snooze_notifications, mark_notifications_done
exit: An item has been deferred or a notification cleared, after a spoken confirmation.
