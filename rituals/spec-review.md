---
id: spec-review
title: Spec review
role: Architect
description: Review a spec section by section — diff, read, discuss, decide
allowedTools: get_my_work, get_review_queue, get_review, get_spec, get_spec_outline, get_spec_section, diff_spec, list_comments, list_notifications, search, add_comment, defer_review_item, decide_review, approve_spec
---

## 1. Pick a spec
action: queue_top
prompt: Which spec would you like to review? Say "the first one", or name it.
tools: get_review_queue, get_spec, get_review
exit: One of the top three specs is in focus.

## 2. See what changed
action: diff
tools: diff_spec
exit: You have heard the sections added, changed or removed since the last decision.

## 3. Read a section
action: outline
prompt: Which section should I read?
tools: get_spec_section
exit: A section has been read aloud and its open comments noted.

## 4. Check the discussion
action: discussion
prompt: Want the latest reply on it?
tools: list_comments, list_notifications
exit: The latest reply or comment has been read back.

## 5. Decide
action: decide
prompt: Approve it, request changes, or comment?
tools: approve_spec, decide_review, defer_review_item
exit: The decision is read back, confirmed with a spoken yes, and recorded — or the item is deferred.
