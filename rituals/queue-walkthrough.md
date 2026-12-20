---
id: queue-walkthrough
title: Queue walkthrough
role: Chief of staff
description: A guided sitting through what's waiting for review — opening brief, one item at a time, decisions read back and recorded, next-item offers, closing summary
allowedTools: get_review_queue, get_my_work, get_review, get_spec, get_spec_outline, get_spec_section, diff_spec, get_code_plan, list_comments, list_notifications, search, decide_review, approve_spec, add_comment, defer_review_item, resolve_comment, mark_notifications_done, snooze_notifications
---

## 1. Opening brief
action: walkthrough_brief
prompt: Start the sitting, or say "start with the second one" to reorder.
tools: get_review_queue, get_my_work
exit: The brief has been read and the sitting has started.

## 2. Walk the queue
action: walkthrough_item
prompt: Approve it, request changes, comment, defer, or skip.
tools: diff_spec, get_spec_outline, get_spec_section, get_code_plan, list_comments, decide_review, approve_spec, add_comment, defer_review_item
exit: Every agenda item has an outcome: decided, commented, deferred or skipped.

## 3. Close
action: walkthrough_close
prompt: The sitting is saved.
tools: get_my_work
exit: Outcomes and what is left have been summarised and checkedAt is stored.
