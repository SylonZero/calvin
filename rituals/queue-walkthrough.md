---
id: queue-walkthrough
title: Review pass
role: Engineering manager
description: Go through what's waiting for your review and decide
allowedTools: get_review_queue, get_my_work, get_review, get_spec, get_spec_outline, get_spec_section, diff_spec, get_code_plan, list_comments, list_notifications, search, decide_review, approve_spec, add_comment, defer_review_item, resolve_comment, mark_notifications_done, snooze_notifications
---

## 1. Opening brief
action: walkthrough_brief
prompt: Start the pass, or say "start with the second one" to reorder.
tools: get_review_queue, get_my_work
exit: The overview has been read and the pass has started.

## 2. Walk the queue
action: walkthrough_item
prompt: Approve it, ask for changes, or leave it for tomorrow?
tools: diff_spec, get_spec_outline, get_spec_section, get_code_plan, list_comments, decide_review, approve_spec, add_comment, defer_review_item
exit: Every item has an outcome: approved, changes asked, commented, left for tomorrow or skipped.

## 3. Close
action: walkthrough_close
prompt: The pass is saved.
tools: get_my_work
exit: Outcomes and what is left have been summarised and checkedAt is stored.
